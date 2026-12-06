-- Monday v1 Option B: the consumed step-up proofs and the durable control
-- state (MONDAY.md r2 S1 and S3, `002_monday_stepup_and_control_state.sql`).
--
-- `remote.step_up_jti` is the replay fence. The app inserts the `jti` of a proof
-- before it is accepted; a second presentation of the same `jti` fails the
-- primary key and the proof is refused. Expired rows are deleted so the table
-- stays small.
--
-- `remote.control_state` is the kill/quarantine latch. It is a single row, read
-- once at startup and rewritten by kill, quarantine, reactivate and
-- quarantine-recovery, so the state survives a pod restart and a GitOps
-- reconcile. Holding it here rather than in a Secret means a kill does not wait
-- for Secret propagation and does not depend on `kubectl scale`.
--
-- Ownership follows audit-schema.sql: the shapes belong to remote_migration,
-- the app holds only the statements it needs.

begin;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'remote_migration') then
    create role remote_migration nologin;
  end if;
end
$$;

create schema if not exists remote authorization remote_migration;

create table if not exists remote.step_up_jti (
  jti uuid primary key,
  consumed_at timestamptz not null default now(),
  expires_at timestamptz not null,
  -- A proof is never recorded as already expired or valid for longer than the
  -- bounded step-up window the startup config enforces.
  constraint step_up_jti_expires_after_consumed check (expires_at > consumed_at)
);

alter table remote.step_up_jti owner to remote_migration;
alter schema remote owner to remote_migration;

-- One row, enforced by the primary key on a constant: a second `control_state`
-- row is impossible, so a reader never has to choose between two latches.
create table if not exists remote.control_state (
  singleton boolean primary key default true check (singleton),
  state text not null default 'active' check (state in ('active', 'killed', 'quarantined')),
  reason text,
  -- True when both /trunk/v1 links answered the same probe: two live holders of
  -- the pinned key, which burns the fingerprint for good (S6).
  simultaneous_custody_confirmed boolean not null default false,
  -- Fingerprints revoked by `POST /api/v1/kill { revokeKey: true }`. They stay
  -- rejected across restarts without touching any K8s Secret.
  revoked_node_fingerprints text[] not null default '{}',
  updated_at timestamptz not null default now()
);

alter table remote.control_state owner to remote_migration;

insert into remote.control_state (singleton, state)
values (true, 'active')
on conflict (singleton) do nothing;

-- Nothing is inherited from PUBLIC.
revoke all on schema remote from public;
revoke all on remote.step_up_jti from public;
revoke all on remote.control_state from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'remote_app') then
    -- The app inserts a proof, reads it back and prunes the expired rows.
    grant usage on schema remote to remote_app;
    grant select, insert, delete on remote.step_up_jti to remote_app;
    -- No UPDATE: a consumed proof is immutable until it is deleted.
    revoke update, truncate on remote.step_up_jti from remote_app;
    -- The latch is read and rewritten in place, never deleted: UPDATE is the
    -- only way kill and reactivate may move it.
    grant select, insert, update on remote.control_state to remote_app;
    revoke delete, truncate on remote.control_state from remote_app;
  end if;
end
$$;

-- The migration role never logs in and keeps no data privilege of its own.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'remote_migration' and rolcanlogin) then
    raise exception 'remote_migration must not be able to log in';
  end if;
end
$$;

commit;
