-- Disposable test database only: simulated claims test PostgreSQL authorization, not JWT signatures.
-- Legacy Supabase sessions: pinned project issuer, disabled Firebase approvals and the
-- legacy_sessions_allowed cutover flag. Firebase sessions must be unaffected.
begin;
create function pg_temp.check_true(ok boolean, message text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception '%', message; end if; end; $$;
create function pg_temp.legacy(issuer text, subject text, audience text default 'authenticated') returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claims', jsonb_build_object('iss', issuer, 'aud', audience,
    'sub', subject, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', subject, true);
end; $$;
create function pg_temp.firebase(uid text, owner uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', jsonb_build_object('iss', 'https://securetoken.google.com/fictional-project',
    'aud', 'fictional-project', 'sub', uid, 'role', 'authenticated', 'email_verified', true,
    'app_owner_id', owner)::text, true);
  perform set_config('request.jwt.claim.sub', '', true);
end; $$;
create function pg_temp.sees(vehicle uuid) returns boolean language sql as $$
  select exists (select 1 from public.vehicles where id = vehicle);
$$;

-- New column: present, not null, default true (current production behaviour preserved).
select pg_temp.check_true((select legacy_sessions_allowed from app_private.firebase_config where singleton),
  'Legacy sessions must stay allowed by default');
select pg_temp.check_true((select attnotnull from pg_attribute
  where attrelid = 'app_private.firebase_config'::regclass and attname = 'legacy_sessions_allowed'), 'Flag must be NOT NULL');

-- Override the seeded project only inside this rolled-back disposable fixture.
update app_private.firebase_config set project_id = 'fictional-project' where singleton;
insert into app_private.app_users(id) values
  ('00000000-0000-4000-8000-0000000d1001'), ('00000000-0000-4000-8000-0000000d2001'),
  ('00000000-0000-4000-8000-0000000d3001'), ('00000000-0000-4000-8000-0000000d4001'),
  ('00000000-0000-4000-8000-0000000d5001');
insert into public.vehicles(id, owner_id, type, make, model, year, engine, mileage) values
  ('00000000-0000-4000-8000-0000000d1002', '00000000-0000-4000-8000-0000000d1001', 'car', 'Fictional', 'Legacy plain', 2020, 'Example', 1000),
  ('00000000-0000-4000-8000-0000000d2002', '00000000-0000-4000-8000-0000000d2001', 'car', 'Fictional', 'Legacy mapping disabled', 2020, 'Example', 1000),
  ('00000000-0000-4000-8000-0000000d3002', '00000000-0000-4000-8000-0000000d3001', 'car', 'Fictional', 'Identity disabled', 2020, 'Example', 1000),
  ('00000000-0000-4000-8000-0000000d4002', '00000000-0000-4000-8000-0000000d4001', 'car', 'Fictional', 'Legacy mapping enabled', 2020, 'Example', 1000),
  ('00000000-0000-4000-8000-0000000d5002', '00000000-0000-4000-8000-0000000d5001', 'car', 'Fictional', 'Firebase only', 2020, 'Example', 1000);
-- d2: explicit legacy mapping approval that an operator disabled (no identity yet).
insert into app_private.firebase_provisioning_approvals(firebase_uid, existing_owner_id, enabled) values
  ('fictional-legacy-d2', '00000000-0000-4000-8000-0000000d2001', false);
-- d3: provisioned Firebase identity whose approval was disabled.
-- d4: enabled legacy mapping already provisioned. d5: ordinary Firebase user.
insert into app_private.firebase_identities(firebase_uid, owner_id) values
  ('fictional-legacy-d3', '00000000-0000-4000-8000-0000000d3001'),
  ('fictional-legacy-d4', '00000000-0000-4000-8000-0000000d4001'),
  ('fictional-legacy-d5', '00000000-0000-4000-8000-0000000d5001');
insert into app_private.firebase_provisioning_approvals(firebase_uid, existing_owner_id, enabled) values
  ('fictional-legacy-d3', null, false),
  ('fictional-legacy-d4', '00000000-0000-4000-8000-0000000d4001', true),
  ('fictional-legacy-d5', null, true);

set local role authenticated;
-- This project's issuer keeps working while the flag is true.
select pg_temp.legacy('https://ttwlscydylnaogawmgce.supabase.co/auth/v1', '00000000-0000-4000-8000-0000000d1001');
select pg_temp.check_true(public.current_app_owner() = '00000000-0000-4000-8000-0000000d1001', 'Pinned legacy session lost');
select pg_temp.check_true(pg_temp.sees('00000000-0000-4000-8000-0000000d1002'), 'Pinned legacy owner cannot read vehicle');
-- Another Supabase project (or a look-alike issuer) is refused.
select pg_temp.legacy('https://abcdefghijklmnopqrst.supabase.co/auth/v1', '00000000-0000-4000-8000-0000000d1001');
select pg_temp.check_true(public.current_app_owner() is null, 'Foreign Supabase project accepted');
select pg_temp.check_true(not pg_temp.sees('00000000-0000-4000-8000-0000000d1002'), 'Foreign Supabase project can read vehicle');
select pg_temp.legacy('https://ttwlscydylnaogawmgce.supabase.co/auth/v1/', '00000000-0000-4000-8000-0000000d1001');
select pg_temp.check_true(public.current_app_owner() is null, 'Issuer with trailing slash accepted');
select pg_temp.legacy('http://ttwlscydylnaogawmgce.supabase.co/auth/v1', '00000000-0000-4000-8000-0000000d1001');
select pg_temp.check_true(public.current_app_owner() is null, 'Non-HTTPS issuer accepted');
select pg_temp.legacy('https://ttwlscydylnaogawmgce.supabase.co.evil.example/auth/v1', '00000000-0000-4000-8000-0000000d1001');
select pg_temp.check_true(public.current_app_owner() is null, 'Look-alike issuer accepted');
select pg_temp.legacy('https://ttwlscydylnaogawmgce.supabase.co/auth/v1', '00000000-0000-4000-8000-0000000d1001', 'anon');
select pg_temp.check_true(public.current_app_owner() is null, 'Wrong legacy audience accepted');
-- A disabled Firebase approval ends that owner's legacy session.
select pg_temp.legacy('https://ttwlscydylnaogawmgce.supabase.co/auth/v1', '00000000-0000-4000-8000-0000000d2001');
select pg_temp.check_true(public.current_app_owner() is null, 'Legacy session survived a disabled legacy mapping');
select pg_temp.check_true(not pg_temp.sees('00000000-0000-4000-8000-0000000d2002'), 'Disabled legacy mapping can read vehicle');
select pg_temp.legacy('https://ttwlscydylnaogawmgce.supabase.co/auth/v1', '00000000-0000-4000-8000-0000000d3001');
select pg_temp.check_true(public.current_app_owner() is null, 'Legacy session survived a disabled Firebase identity');
select pg_temp.check_true(not pg_temp.sees('00000000-0000-4000-8000-0000000d3002'), 'Disabled Firebase identity can read vehicle');
-- An enabled mapping does not block the legacy session.
select pg_temp.legacy('https://ttwlscydylnaogawmgce.supabase.co/auth/v1', '00000000-0000-4000-8000-0000000d4001');
select pg_temp.check_true(public.current_app_owner() = '00000000-0000-4000-8000-0000000d4001', 'Enabled mapping blocked legacy session');
-- Firebase sessions are unaffected.
select pg_temp.firebase('fictional-legacy-d5', '00000000-0000-4000-8000-0000000d5001');
select pg_temp.check_true(public.current_app_owner() = '00000000-0000-4000-8000-0000000d5001', 'Firebase session broken');
select pg_temp.check_true(pg_temp.sees('00000000-0000-4000-8000-0000000d5002'), 'Firebase owner cannot read vehicle');
select pg_temp.firebase('fictional-legacy-d3', '00000000-0000-4000-8000-0000000d3001');
select pg_temp.check_true(public.current_app_owner() is null, 'Disabled Firebase identity accepted');
-- Disabling an approval later takes effect immediately for the legacy session too.
reset role;
update app_private.firebase_provisioning_approvals set enabled = false where firebase_uid = 'fictional-legacy-d4';
set local role authenticated;
select pg_temp.legacy('https://ttwlscydylnaogawmgce.supabase.co/auth/v1', '00000000-0000-4000-8000-0000000d4001');
select pg_temp.check_true(public.current_app_owner() is null, 'Legacy session survived disabling its mapping');

-- Cutover: with the flag off, no legacy session gets an owner; Firebase still works.
reset role;
update app_private.firebase_config set legacy_sessions_allowed = false where singleton;
set local role authenticated;
select pg_temp.legacy('https://ttwlscydylnaogawmgce.supabase.co/auth/v1', '00000000-0000-4000-8000-0000000d1001');
select pg_temp.check_true(public.current_app_owner() is null, 'Legacy session accepted after cutover');
select pg_temp.check_true(not pg_temp.sees('00000000-0000-4000-8000-0000000d1002'), 'Legacy session can read vehicle after cutover');
select pg_temp.firebase('fictional-legacy-d5', '00000000-0000-4000-8000-0000000d5001');
select pg_temp.check_true(public.current_app_owner() = '00000000-0000-4000-8000-0000000d5001', 'Firebase session broken by cutover');
select pg_temp.check_true(pg_temp.sees('00000000-0000-4000-8000-0000000d5002'), 'Firebase owner lost vehicle after cutover');
reset role;
-- Privileges are unchanged: anon still cannot execute the identity function.
select pg_temp.check_true(not has_function_privilege('anon', 'public.current_app_owner()', 'execute')
  and has_function_privilege('authenticated', 'public.current_app_owner()', 'execute'), 'current_app_owner grants changed');
rollback;
select 'PASS: legacy session issuer pinning, disabled-approval cutover, legacy_sessions_allowed flag, Firebase sessions unaffected; fixtures rolled back' as result;
