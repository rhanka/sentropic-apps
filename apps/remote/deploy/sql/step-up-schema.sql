-- Remote Monday Option B state: single-use step-up JTI store and durable
-- kill/quarantine control state (schema, ownership and least-privilege grants).
--
-- Applied by a NON-application owner role (migration Job), never by remote_app.
-- Idempotent: safe to replay on an existing database.

begin;

-- Owning role never logs in.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'remote_owner') then
    create role remote_owner nologin;
  end if;
end
$$;

create schema if not exists remote authorization remote_owner;

-- Single-use step-up JTI table (S1 / SAT-01).
create table if not exists remote.step_up_jti (
  jti uuid primary key,
  site_session_id text,
  user_id text,
  purpose text,
  target_id text,
  binding_kind text check (binding_kind is null or binding_kind in ('connection', 'pop-jkt')),
  binding_value text,
  consumed_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists step_up_jti_expires_at_idx
  on remote.step_up_jti (expires_at);

-- Durable singleton control latch for kill switch, revoked keys, and duplicate
-- workstation key quarantine (S3 / S6 / SAT-07 / SAT-09).
create table if not exists remote.v1_control_state (
  singleton_id boolean primary key default true check (singleton_id),
  state text not null default 'active' check (state in ('active', 'killed', 'quarantined')),
  reason text,
  simultaneous_custody_confirmed boolean not null default false,
  revoked_node_fingerprints text[] not null default '{}',
  updated_at timestamptz not null default now()
);

insert into remote.v1_control_state (singleton_id, state)
values (true, 'active')
on conflict (singleton_id) do nothing;

alter table remote.step_up_jti owner to remote_owner;
alter table remote.v1_control_state owner to remote_owner;
alter schema remote owner to remote_owner;

-- Strip PUBLIC inheritance first.
revoke all on schema remote from public;
revoke all on remote.step_up_jti from public;
revoke all on remote.v1_control_state from public;

-- Least-privilege grants for remote_app.
grant usage on schema remote to remote_app;
grant select, insert, delete on remote.step_up_jti to remote_app;
grant select, insert, update on remote.v1_control_state to remote_app;

-- The append-only audit writer holds zero privileges on schema remote.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'remote_audit_writer') then
    revoke all on schema remote from remote_audit_writer;
    revoke all on remote.step_up_jti from remote_audit_writer;
    revoke all on remote.v1_control_state from remote_audit_writer;
  end if;
end
$$;

-- Self-verification guard: fail closed if any unexpected privilege exists.
do $$
declare
  platform_roles text[] := '{}';
  jti_privileges text[] := array['SELECT', 'INSERT', 'DELETE'];
  ctl_privileges text[] := array['SELECT', 'INSERT', 'UPDATE'];
  leaking record;
begin
  for leaking in
    select privilege_type as privilege, 'remote.step_up_jti' as object
    from information_schema.role_table_grants
    where table_schema = 'remote' and table_name = 'step_up_jti'
      and grantee = 'remote_app'
      and privilege_type <> all (jti_privileges)
    union all
    select privilege_type as privilege, 'remote.v1_control_state' as object
    from information_schema.role_table_grants
    where table_schema = 'remote' and table_name = 'v1_control_state'
      and grantee = 'remote_app'
      and privilege_type <> all (ctl_privileges)
    union all
    select 'GRANT OPTION' as privilege, table_schema || '.' || table_name as object
    from information_schema.role_table_grants
    where table_schema = 'remote'
      and table_name in ('step_up_jti', 'v1_control_state')
      and grantee = 'remote_app'
      and is_grantable = 'YES'
  loop
    raise exception 'unexpected privilege % on % for remote_app', leaking.privilege, leaking.object;
  end loop;

  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee
    from pg_namespace namespaces,
    lateral aclexplode(namespaces.nspacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'remote' and acl.privilege_type = 'CREATE'
      and coalesce(roles.rolname, 'PUBLIC') <> 'remote_owner'
  loop
    raise exception 'unexpected schema CREATE on remote for %', leaking.grantee;
  end loop;

  for leaking in
    select distinct grantee, table_schema || '.' || table_name as object
    from information_schema.role_table_grants
    where table_schema = 'remote'
      and table_name in ('step_up_jti', 'v1_control_state')
      and grantee <> all (array['remote_owner', 'remote_app'] || platform_roles)
    union all
    select distinct grantee, 'schema remote' as object
    from information_schema.role_usage_grants
    where object_schema = 'remote' and object_type = 'SCHEMA'
      and grantee <> all (array['remote_owner', 'remote_app'] || platform_roles)
  loop
    raise exception 'unexpected privilege on % for %', leaking.object, leaking.grantee;
  end loop;
end
$$;

commit;
