-- Disposable test database only: fictional fixtures and simulated claims.
-- Anonymous Storage reads get no vehicle photos and no error; owner access is unchanged.
begin;
update app_private.firebase_config set project_id = 'fictional-project' where singleton;
insert into app_private.app_users(id) values ('00000000-0000-4000-8000-0000000e9001'), ('00000000-0000-4000-8000-0000000e9002');
insert into app_private.firebase_identities(firebase_uid, owner_id) values
  ('fictional-storage-1', '00000000-0000-4000-8000-0000000e9001'), ('fictional-storage-2', '00000000-0000-4000-8000-0000000e9002');
insert into app_private.firebase_provisioning_approvals(firebase_uid) values ('fictional-storage-1'), ('fictional-storage-2');
insert into public.vehicles(id, owner_id, type, make, model, year, engine, mileage) values
  ('00000000-0000-4000-8000-0000000e9011', '00000000-0000-4000-8000-0000000e9001', 'car', 'Fictional', 'Storage guard', 2020, 'Example', 1000);
insert into storage.objects(bucket_id, name, metadata) values ('vehicle-photos',
  '00000000-0000-4000-8000-0000000e9011/00000000-0000-4000-8000-0000000e9012.webp', '{"size":1000,"mimetype":"image/webp"}');
insert into public.vehicle_photos(vehicle_id, object_path, byte_size) values ('00000000-0000-4000-8000-0000000e9011',
  '00000000-0000-4000-8000-0000000e9011/00000000-0000-4000-8000-0000000e9012.webp', 1000);
insert into storage.buckets(id, name) values ('fictional-other', 'fictional-other');
insert into storage.objects(bucket_id, name) values ('fictional-other', 'fictional/readme.txt');
create function pg_temp.check_true(ok boolean, message text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception '%', message; end if; end; $$;

select pg_temp.check_true((select roles = '{anon}'::name[] and permissive = 'RESTRICTIVE' and qual not like '%current_app_owner%'
  from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'vehicle_photos_read_guard_anon'),
  'Anonymous guard must be restrictive, anon-only and function-free');
select pg_temp.check_true((select roles = '{authenticated}'::name[] and permissive = 'RESTRICTIVE' and cmd = 'SELECT'
  from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'vehicle_photos_read_guard'),
  'Authenticated guard must stay restrictive');
select pg_temp.check_true(not has_function_privilege('anon', 'public.current_app_owner()', 'execute'),
  'anon must not execute current_app_owner');

-- No permissive anon policy: anonymous reads return nothing and do not error.
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select pg_temp.check_true((select count(*) = 0 from storage.objects where bucket_id = 'vehicle-photos'), 'Anonymous read saw vehicle photos');
select pg_temp.check_true((select count(*) = 0 from storage.objects), 'Anonymous read without a policy must be empty');
reset role;
-- Another feature's broad read policy: other buckets work for anon, vehicle photos stay hidden.
create policy fictional_broad_storage_read on storage.objects for select to anon, authenticated using (true);
set local role anon;
select pg_temp.check_true((select count(*) = 0 from storage.objects where bucket_id = 'vehicle-photos'), 'Anonymous read saw vehicle photos via broad policy');
select pg_temp.check_true((select count(*) = 1 from storage.objects where bucket_id = 'fictional-other'), 'Anonymous read of other bucket failed');
reset role;

-- Owner access is unchanged; another owner sees no photo.
set local role authenticated;
select set_config('request.jwt.claims', '{"iss":"https://securetoken.google.com/fictional-project","aud":"fictional-project","sub":"fictional-storage-1","role":"authenticated","email_verified":true,"app_owner_id":"00000000-0000-4000-8000-0000000e9001"}', true);
select pg_temp.check_true((select count(*) = 1 from storage.objects where bucket_id = 'vehicle-photos'), 'Owner lost photo access');
select set_config('request.jwt.claims', '{"iss":"https://securetoken.google.com/fictional-project","aud":"fictional-project","sub":"fictional-storage-2","role":"authenticated","email_verified":true,"app_owner_id":"00000000-0000-4000-8000-0000000e9002"}', true);
select pg_temp.check_true((select count(*) = 0 from storage.objects where bucket_id = 'vehicle-photos'), 'Other owner can read photo');
select pg_temp.check_true((select count(*) = 1 from storage.objects where bucket_id = 'fictional-other'), 'Authenticated read of other bucket failed');
reset role;
rollback;
select 'PASS: anonymous Storage reads return no vehicle photos without error; owner photo access unchanged' as result;
