-- Disposable test database only. Catalog-wide privilege and RLS invariants, run after
-- every migration. bootstrap.sql mirrors Supabase's default grants, so any public object
-- that a migration forgets to lock down is caught here.
begin;
create function pg_temp.check_true(ok boolean, message text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception '%', message; end if; end; $$;

-- The checks below are not vacuous: Supabase-style default grants are active, so a new
-- public table/function is exposed to anon until a migration revokes it.
create table public.rls_catalog_probe(id integer);
create function public.rls_catalog_probe_fn() returns integer language sql as $$ select 1 $$;
select pg_temp.check_true(has_table_privilege('anon', 'public.rls_catalog_probe', 'select')
  and has_table_privilege('authenticated', 'public.rls_catalog_probe', 'insert')
  and has_function_privilege('anon', 'public.rls_catalog_probe_fn()', 'execute'),
  'bootstrap.sql must mirror Supabase default privileges on schema public');
drop function public.rls_catalog_probe_fn();
drop table public.rls_catalog_probe;
select pg_temp.check_true((select count(*) >= 8 from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'),
  'Expected the application tables in schema public');

do $$
declare
  r record;
  failures text[] := '{}';
  -- public functions anon may legitimately execute. Keep empty unless justified.
  -- Trigger functions are exempt below: PostgreSQL refuses to call them outside a trigger.
  anon_allowlist text[] := '{}';
begin
  -- 1. Every public table has RLS enabled AND forced (owner-bypass closed).
  for r in select c.relname, c.relrowsecurity, c.relforcerowsecurity from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
  loop
    if not (r.relrowsecurity and r.relforcerowsecurity) then
      failures := failures || format('table public.%I must enable and force RLS', r.relname);
    end if;
  end loop;

  -- 2. anon has no privilege on any public relation or column, nor any sequence.
  for r in select c.oid, c.relname, c.relkind from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
  loop
    if r.relkind = 'S' then
      if has_sequence_privilege('anon', r.oid, 'USAGE,SELECT,UPDATE') then
        failures := failures || format('anon has privileges on sequence public.%I', r.relname);
      end if;
    elsif has_table_privilege('anon', r.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      or has_any_column_privilege('anon', r.oid, 'SELECT,INSERT,UPDATE,REFERENCES') then
      failures := failures || format('anon has privileges on public.%I', r.relname);
    end if;
  end loop;

  -- 3. anon cannot execute any public function except the explicit allowlist.
  for r in select p.oid, p.oid::regprocedure::text as signature from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.prorettype <> 'trigger'::regtype
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass
        and d.objid = p.oid and d.deptype = 'e')
  loop
    if has_function_privilege('anon', r.oid, 'EXECUTE') and not (r.signature = any(anon_allowlist)) then
      failures := failures || format('anon can execute %s', r.signature);
    end if;
  end loop;

  -- 4. Every SECURITY DEFINER function in public/app_private pins an empty search_path.
  for r in select p.oid::regprocedure::text as signature, p.proconfig from pg_proc p
    where p.pronamespace in ('public'::regnamespace, 'app_private'::regnamespace) and p.prosecdef
  loop
    if not coalesce('search_path=""' = any(r.proconfig), false) then
      failures := failures || format('SECURITY DEFINER %s must set search_path = ''''', r.signature);
    end if;
  end loop;

  if cardinality(failures) > 0 then
    raise exception 'RLS catalog invariants failed: %', array_to_string(failures, '; ');
  end if;
end;
$$;
rollback;
select 'PASS: public tables force RLS, anon has no table/sequence/function access, SECURITY DEFINER functions pin search_path' as result;
