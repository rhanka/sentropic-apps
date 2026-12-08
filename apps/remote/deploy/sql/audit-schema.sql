-- Remote append-only audit trail: schema, ownership and grants.
--
-- INTERIM PATH. This reviewed SQL file is applied by a NON-application owner
-- role (a migration Job run by the platform), never by the Remote app. The
-- target state is the sentbase-cloudnative role/grant declaration; this file is
-- the stopgap until those roles and grants are declared there.
--
-- Ordering inside this file matters: PUBLIC loses every privilege first, the
-- writer is granted only what it needs, and the application role is granted
-- nothing. The file is idempotent: it can be replayed on an existing database.

begin;

-- The owning role never logs in.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'audit_owner') then
    create role audit_owner nologin;
  end if;
end
$$;

-- Schema and table are owned by audit_owner, not by the applying role.
create schema if not exists audit authorization audit_owner;

create table if not exists audit.events (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  event text not null,
  count integer not null check (count > 0),
  payload jsonb not null
);

alter table audit.events owner to audit_owner;
alter schema audit owner to audit_owner;

-- The identity sequence follows the table and belongs to the owner role.
do $$
declare
  sequence_name text;
begin
  select pg_get_serial_sequence('audit.events', 'id') into sequence_name;
  if sequence_name is not null then
    execute format('alter sequence %s owner to audit_owner', sequence_name);
  end if;
end
$$;

-- Nothing is inherited from PUBLIC.
revoke all on schema audit from public;
revoke all on audit.events from public;
revoke all on all sequences in schema audit from public;

-- The writer may append and nothing else: no SELECT, UPDATE, DELETE or TRUNCATE.
-- Inserting into an identity column needs no privilege on its sequence, so the
-- writer is granted nothing beyond the schema and the table.
grant usage on schema audit to remote_audit_writer;
grant insert on audit.events to remote_audit_writer;

-- The application role keeps no privilege on the audit schema at all. The
-- identity sequence also loses its PUBLIC grants so this role cannot use it.
-- Every statement is guarded: the DDL may run before remote_app exists.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'remote_app') then
    revoke all on schema audit from remote_app;
    revoke all on audit.events from remote_app;
    revoke all on all sequences in schema audit from remote_app;
  end if;
end
$$;

-- The granted privileges stand alone: any other grantee is a silent back door.
-- This guard covers object, column, sequence and schema ACLs only. Role
-- attributes, role memberships, a pre-existing audit_owner definition and a
-- pre-existing audit.events shape are not converged here and stay entirely on
-- the platform side: the writer must already exist (the grants need it), the
-- owner is created NOLOGIN only if absent, and membership/attribute
-- invariants belong to the platform's role administration.
--
-- PLATFORM ALLOWLIST. The platform (sentbase) adds the backup and reader roles,
-- for example a pg_dump role needing schema USAGE and table SELECT. List such a
-- role in platform_roles below when it is introduced; do not grant it in this
-- file. The allowlist is empty today.
do $$
declare
  -- Roles the platform may grant beyond audit_owner and remote_audit_writer.
  platform_roles text[] := '{}';
  -- The only table privilege remote_audit_writer may hold.
  writer_privileges text[] := array['INSERT'];
  leaking record;
begin
  -- remote_audit_writer holds INSERT on audit.events and nothing else: no
  -- SELECT, UPDATE, DELETE or TRUNCATE, and no grant option.
  for leaking in
    select privilege_type as privilege
    from information_schema.role_table_grants
    where table_schema = 'audit' and table_name = 'events'
      and grantee = 'remote_audit_writer'
      and privilege_type <> all (writer_privileges)
    union all
    select 'GRANT OPTION' as privilege
    from information_schema.role_table_grants
    where table_schema = 'audit' and table_name = 'events'
      and grantee = 'remote_audit_writer' and is_grantable = 'YES'
    union all
    -- The writer needs no sequence privilege: an identity insert does not use
    -- the sequence through the role.
    select object_type as privilege
    from information_schema.role_usage_grants
    where object_schema = 'audit' and object_type = 'SEQUENCE'
      and grantee = 'remote_audit_writer'
  loop
    raise exception 'unexpected privilege % for remote_audit_writer', leaking.privilege;
  end loop;

  -- No column privilege exists anywhere on audit.events: the DDL grants none.
  -- A column SELECT or UPDATE would defeat append-only protection while the
  -- table-level loops stay green. Column ACLs come from pg_attribute.attacl.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee,
           attrs.attname as column_name, acl.privilege_type as privilege
    from pg_class tables
    join pg_namespace namespaces on namespaces.oid = tables.relnamespace
    join pg_attribute attrs on attrs.attrelid = tables.oid
      and attrs.attnum > 0 and not attrs.attisdropped
    cross join lateral aclexplode(attrs.attacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'audit' and tables.relname = 'events' and tables.relkind = 'r'
      and coalesce(roles.rolname, 'PUBLIC') = 'remote_audit_writer'
    union all
    select distinct coalesce(roles.rolname, 'PUBLIC'),
           attrs.attname, acl.privilege_type
    from pg_class tables
    join pg_namespace namespaces on namespaces.oid = tables.relnamespace
    join pg_attribute attrs on attrs.attrelid = tables.oid
      and attrs.attnum > 0 and not attrs.attisdropped
    cross join lateral aclexplode(attrs.attacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'audit' and tables.relname = 'events' and tables.relkind = 'r'
      and coalesce(roles.rolname, 'PUBLIC') <> all (array['audit_owner', 'remote_audit_writer'] || platform_roles)
  loop
    raise exception 'unexpected column privilege % on audit.events.% for %',
      leaking.privilege, leaking.column_name, leaking.grantee;
  end loop;

  -- Nothing leaks on a sequence, to any grantee. The information-schema view
  -- reports USAGE but not SELECT, so both come from the ACL it derives from.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee
    from pg_class sequences
    join pg_namespace namespaces on namespaces.oid = sequences.relnamespace
    cross join lateral aclexplode(sequences.relacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'audit' and sequences.relkind = 'S'
      and coalesce(roles.rolname, 'PUBLIC') <> all (array['audit_owner', 'remote_audit_writer'] || platform_roles)
    union all
    select distinct coalesce(roles.rolname, 'PUBLIC')
    from pg_class sequences
    join pg_namespace namespaces on namespaces.oid = sequences.relnamespace
    cross join lateral aclexplode(sequences.relacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'audit' and sequences.relkind = 'S'
      and coalesce(roles.rolname, 'PUBLIC') = 'remote_audit_writer'
    union all
    select distinct grantee
    from information_schema.role_usage_grants
    where object_schema = 'audit' and object_type = 'SEQUENCE'
      and grantee <> all (array['audit_owner', 'remote_audit_writer'] || platform_roles)
  loop
    raise exception 'unexpected sequence privilege on schema audit for %', leaking.grantee;
  end loop;

  -- Schema CREATE would let a grantee add objects under audit: only its owner
  -- holds it, never the writer nor a platform role.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee
    from pg_namespace namespaces,
    lateral aclexplode(namespaces.nspacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'audit' and acl.privilege_type = 'CREATE'
      and coalesce(roles.rolname, 'PUBLIC') <> 'audit_owner'
  loop
    raise exception 'unexpected schema CREATE on audit for %', leaking.grantee;
  end loop;

  -- Schema USAGE with the grant option would let a grantee re-grant access to
  -- the namespace: only its owner holds it, as for CREATE.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee
    from pg_namespace namespaces,
    lateral aclexplode(namespaces.nspacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'audit' and acl.privilege_type = 'USAGE'
      and acl.is_grantable
      and coalesce(roles.rolname, 'PUBLIC') <> 'audit_owner'
  loop
    raise exception 'unexpected schema USAGE grant option on audit for %', leaking.grantee;
  end loop;

  -- Any grantee beyond the declared ones is a silent back door.
  for leaking in
    select distinct grantee, 'audit.events' as object
    from information_schema.role_table_grants
    where table_schema = 'audit' and table_name = 'events'
      and grantee <> all (array['audit_owner', 'remote_audit_writer'] || platform_roles)
    union all
    select distinct grantee, 'schema audit' as object
    from information_schema.role_usage_grants
    where object_schema = 'audit' and object_type = 'SCHEMA'
      and grantee <> all (array['audit_owner', 'remote_audit_writer'] || platform_roles)
  loop
    raise exception 'unexpected privilege on % for %', leaking.object, leaking.grantee;
  end loop;
end
$$;

commit;
