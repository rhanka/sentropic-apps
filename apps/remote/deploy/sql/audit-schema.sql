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
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'remote_app') then
    revoke all on schema audit from remote_app;
    revoke all on audit.events from remote_app;
  end if;
end
$$;
revoke all on all sequences in schema audit from remote_app;

-- The granted privileges stand alone: any other grantee is a silent back door.
do $$
declare
  leaking record;
begin
  for leaking in
    select distinct grantee, 'audit.events' as object
    from information_schema.role_table_grants
    where table_schema = 'audit' and table_name = 'events'
      and grantee not in ('audit_owner', 'remote_audit_writer')
    union all
    select distinct grantee, 'schema audit' as object
    from information_schema.role_usage_grants
    where object_schema = 'audit' and object_type = 'SCHEMA'
      and grantee not in ('audit_owner', 'remote_audit_writer')
  loop
    raise exception 'unexpected privilege on % for %', leaking.object, leaking.grantee;
  end loop;
end
$$;

commit;
