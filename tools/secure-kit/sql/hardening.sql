-- Postgres hardening for a client app (Neon or any Postgres 15+).
-- ASVS 5.0 V8 (authorization), V14 (data protection), V16 (logging); OWASP Database Security Cheat Sheet.
-- Run as the database owner during setup. Replace app_tenant_data with your tables.

-- 1. Least privilege. Two roles: the owner runs migrations; the app connects as app_runtime,
--    which can read and write rows but cannot create, alter or drop anything.
revoke create on schema public from public;
do $$ begin execute format('revoke all on database %I from public', current_database()); end $$;
create role app_runtime nologin;            -- grant it to the login role your app uses
grant usage on schema public to app_runtime;
alter role app_runtime set statement_timeout = '5s';      -- runaway queries cannot hold the database
alter role app_runtime set idle_in_transaction_session_timeout = '15s';

-- 2. Row-level security: every query sees only the current user's or tenant's rows,
--    even if the application forgets a WHERE clause (IDOR defence, OWASP A01).
create table if not exists app_tenant_data (
  id         bigint generated always as identity primary key,
  tenant_id  text not null,
  owner_id   text not null,
  body       text not null check (length(body) <= 10000),
  created_at timestamptz not null default now()
);
alter table app_tenant_data enable row level security;
alter table app_tenant_data force row level security;   -- applies to the table owner too
create policy tenant_isolation on app_tenant_data
  using (tenant_id = current_setting('app.tenant_id', true))
  with check (tenant_id = current_setting('app.tenant_id', true) and owner_id = current_setting('app.user_id', true));
grant select, insert, update, delete on app_tenant_data to app_runtime;
-- In the app, per request and inside a transaction:
--   select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true);

-- 3. Audit trail for sensitive tables: who changed what, when. Append-only for the app.
create table if not exists audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor text, tenant_id text, table_name text not null, action text not null, row_id text, changes jsonb
);
revoke all on audit_log from app_runtime;
create or replace function audit_row() returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into audit_log(actor, tenant_id, table_name, action, row_id, changes)
  values (current_setting('app.user_id', true), current_setting('app.tenant_id', true), tg_table_name, tg_op,
          coalesce(new.id, old.id)::text,
          case tg_op when 'DELETE' then to_jsonb(old) else to_jsonb(new) end);
  return coalesce(new, old);
end $$;
create trigger app_tenant_data_audit after insert or update or delete on app_tenant_data
  for each row execute function audit_row();

-- 4. Rate limiting shared across app instances (sign-in, forms).
create table if not exists rate_limit (key text primary key, window_start timestamptz not null, hits int not null);
create or replace function rate_limit_hit(p_key text, p_limit int, p_window interval) returns boolean
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  insert into rate_limit as r (key, window_start, hits) values (p_key, now(), 1)
  on conflict (key) do update set
    hits = case when r.window_start < now() - p_window then 1 else r.hits + 1 end,
    window_start = case when r.window_start < now() - p_window then now() else r.window_start end
  returning hits into n;
  return n <= p_limit;
end $$;
revoke all on rate_limit from app_runtime;
grant execute on function rate_limit_hit(text, int, interval) to app_runtime;

-- 5. Neon and hosting settings to turn on outside SQL: TLS required (sslmode=require),
--    point-in-time restore, IP allow-list if the plan has it, separate branch for previews
--    with no production personal data.
