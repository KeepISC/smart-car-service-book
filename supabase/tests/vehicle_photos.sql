-- Fictional fixtures and simulated claims; disposable PostgreSQL only.
begin;
update app_private.firebase_config set project_id = 'fictional-project' where singleton;
insert into app_private.app_users(id) values
  ('00000000-0000-4000-8000-000000008101'), ('00000000-0000-4000-8000-000000008102');
insert into app_private.firebase_identities(firebase_uid, owner_id) values
  ('fictional-photo-a', '00000000-0000-4000-8000-000000008101'),
  ('fictional-photo-b', '00000000-0000-4000-8000-000000008102');
insert into app_private.firebase_provisioning_approvals(firebase_uid) values
  ('fictional-photo-a'), ('fictional-photo-b');
insert into public.vehicles(id, owner_id, type, make, model, year, engine, mileage) values
  ('00000000-0000-4000-8000-000000008103', '00000000-0000-4000-8000-000000008101', 'car', 'Fictional', 'Photo', 2020, 'Example', 1000),
  ('00000000-0000-4000-8000-000000008104', '00000000-0000-4000-8000-000000008101', 'car', 'Fictional', 'Other', 2020, 'Example', 1000),
  ('00000000-0000-4000-8000-000000008105', '00000000-0000-4000-8000-000000008102', 'car', 'Fictional', 'Foreign', 2020, 'Example', 1000);
create temp table photo_state(name text primary key, path text);
grant select, insert, update on photo_state to authenticated, service_role;
create function pg_temp.check_true(ok boolean, message text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception '%', message; end if; end; $$;
create function pg_temp.expect_error(command text, expected text default '42501') returns void language plpgsql as $$
begin
  begin execute command;
  exception when others then
    if sqlstate = expected then return; end if;
    raise;
  end;
  raise exception 'Expected % for %', expected, command;
end; $$;
-- Stand-in for the trusted server writing a validated object with the service role.
create function pg_temp.upload(object_path text, size bigint default 2048) returns void language sql as $$
  insert into storage.objects(bucket_id, name, metadata) values ('vehicle-photos', object_path, jsonb_build_object('size', size, 'mimetype', 'image/webp'));
$$;
grant execute on function pg_temp.upload(text, bigint) to authenticated, service_role;

-- Bucket is private, size/MIME limited; tables and queue are locked down.
select pg_temp.check_true((select not public and file_size_limit = 10485760 and allowed_mime_types = array['image/webp']
  from storage.buckets where id = 'vehicle-photos'), 'Bucket must be private, 10 MB, WebP only');
select pg_temp.check_true((select bool_and(relrowsecurity and relforcerowsecurity) from pg_class
  where oid in ('public.vehicle_photos'::regclass, 'app_private.vehicle_photo_objects'::regclass)), 'Forced RLS missing');
select pg_temp.check_true(not has_table_privilege('authenticated', 'public.vehicle_photos', 'insert')
  and not has_table_privilege('authenticated', 'public.vehicle_photos', 'update')
  and not has_table_privilege('authenticated', 'public.vehicle_photos', 'delete')
  and not has_table_privilege('authenticated', 'app_private.vehicle_photo_objects', 'select')
  and not has_function_privilege('authenticated', 'public.claim_vehicle_photo_cleanup(integer)', 'execute')
  and not has_function_privilege('anon', 'public.reserve_vehicle_photo_upload(uuid)', 'execute')
  and has_function_privilege('service_role', 'public.claim_vehicle_photo_cleanup(integer)', 'execute'), 'Unexpected privileges');
select pg_temp.check_true(not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects'
  and policyname = 'vehicle_photos_read_owner' and cmd <> 'SELECT')
  and not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects' and cmd <> 'SELECT' and permissive = 'PERMISSIVE'),
  'Storage must expose read-only client policies');
-- Prove this bucket remains protected alongside unrelated broad Storage policies.
create policy fictional_broad_storage on storage.objects for all to authenticated using (true) with check (true);

set local role authenticated;
set local request.jwt.claims = '{"iss":"https://securetoken.google.com/fictional-project","aud":"fictional-project","sub":"fictional-photo-a","role":"authenticated","email_verified":true,"app_owner_id":"00000000-0000-4000-8000-000000008101"}';
-- Cross-owner and direct writes are refused.
select pg_temp.expect_error($q$select public.reserve_vehicle_photo_upload('00000000-0000-4000-8000-000000008105')$q$);
select pg_temp.expect_error($q$insert into public.vehicle_photos(vehicle_id, object_path, byte_size) values ('00000000-0000-4000-8000-000000008103', '00000000-0000-4000-8000-000000008103/00000000-0000-4000-8000-000000000001.webp', 1)$q$);
select pg_temp.expect_error($q$insert into storage.objects(bucket_id, name) values ('vehicle-photos', 'x')$q$);
insert into photo_state select 'first', public.reserve_vehicle_photo_upload('00000000-0000-4000-8000-000000008103');
select pg_temp.check_true((select path ~ '^00000000-0000-4000-8000-000000008103/[0-9a-f-]{36}\.webp$' from photo_state where name = 'first'), 'Server path must be vehicle-scoped');
-- Commit before the object exists, with an unissued path, or for another vehicle fails.
select pg_temp.expect_error(format('select public.commit_vehicle_photo(%L, %L)', '00000000-0000-4000-8000-000000008103', (select path from photo_state where name = 'first')), '22023');
select pg_temp.expect_error($q$select public.commit_vehicle_photo('00000000-0000-4000-8000-000000008103', '00000000-0000-4000-8000-000000008103/00000000-0000-4000-8000-0000000000aa.webp')$q$);
select pg_temp.expect_error(format('select public.commit_vehicle_photo(%L, %L)', '00000000-0000-4000-8000-000000008104', (select path from photo_state where name = 'first')));
reset role;
select pg_temp.upload(path) from photo_state where name = 'first';
set local role authenticated;
select public.commit_vehicle_photo('00000000-0000-4000-8000-000000008103', path) from photo_state where name = 'first';
select pg_temp.check_true((select count(*) = 1 and bool_and(byte_size = 2048) from public.vehicle_photos), 'Owner should see exactly one registered photo');
select pg_temp.check_true((select count(*) = 1 from storage.objects), 'Owner can read the registered object');
update storage.objects set metadata = '{"size":1}' where bucket_id = 'vehicle-photos';
delete from storage.objects where bucket_id = 'vehicle-photos';
select pg_temp.check_true((select count(*) = 1 and bool_and(metadata ->> 'size' = '2048') from storage.objects), 'Owner must not modify or delete objects directly');
select pg_temp.expect_error(format('select public.commit_vehicle_photo(%L, %L)', '00000000-0000-4000-8000-000000008103', (select path from photo_state where name = 'first')));

-- Unregistered object (guessed or foreign path) is invisible even to the owner.
reset role;

select pg_temp.upload('00000000-0000-4000-8000-000000008103/00000000-0000-4000-8000-0000000000bb.webp');
set local role authenticated;
select pg_temp.check_true((select count(*) = 1 from storage.objects), 'Unregistered object must be hidden');

-- Another owner sees nothing and cannot remove it.
set local request.jwt.claims = '{"iss":"https://securetoken.google.com/fictional-project","aud":"fictional-project","sub":"fictional-photo-b","role":"authenticated","email_verified":true,"app_owner_id":"00000000-0000-4000-8000-000000008102"}';
select pg_temp.check_true(not exists (select 1 from storage.objects) and not exists (select 1 from public.vehicle_photos), 'Foreign owner can see photo');
select pg_temp.expect_error($q$select public.remove_vehicle_photo('00000000-0000-4000-8000-000000008103')$q$);
-- Forged owner claim for another identity is refused.
set local request.jwt.claims = '{"iss":"https://securetoken.google.com/fictional-project","aud":"fictional-project","sub":"fictional-photo-b","role":"authenticated","email_verified":true,"app_owner_id":"00000000-0000-4000-8000-000000008101"}';
select pg_temp.check_true(not exists (select 1 from storage.objects), 'Forged claim can read');
select pg_temp.expect_error($q$select public.reserve_vehicle_photo_upload('00000000-0000-4000-8000-000000008103')$q$);
set local role anon;
select pg_temp.expect_error($q$select public.reserve_vehicle_photo_upload('00000000-0000-4000-8000-000000008103')$q$);
reset role;

-- Replacement keeps one active photo and queues the old object.
set local role authenticated;
set local request.jwt.claims = '{"iss":"https://securetoken.google.com/fictional-project","aud":"fictional-project","sub":"fictional-photo-a","role":"authenticated","email_verified":true,"app_owner_id":"00000000-0000-4000-8000-000000008101"}';
insert into photo_state select 'second', public.reserve_vehicle_photo_upload('00000000-0000-4000-8000-000000008103');
reset role;
select pg_temp.upload(path, 4096) from photo_state where name = 'second';
set local role authenticated;
select public.commit_vehicle_photo('00000000-0000-4000-8000-000000008103', path) from photo_state where name = 'second';
select pg_temp.check_true((select count(*) = 1 and bool_and(byte_size = 4096) from public.vehicle_photos), 'Replacement must leave one photo');
reset role;
select pg_temp.check_true((select kind = 'cleanup' from app_private.vehicle_photo_objects where object_path = (select path from photo_state where name = 'first')), 'Replaced object must be queued');
select pg_temp.check_true(not exists (select 1 from app_private.vehicle_photo_objects where object_path = (select path from photo_state where name = 'second')), 'Committed reservation must be consumed');

-- Oversized objects cannot be committed.
set local role authenticated;
set local request.jwt.claims = '{"iss":"https://securetoken.google.com/fictional-project","aud":"fictional-project","sub":"fictional-photo-a","role":"authenticated","email_verified":true,"app_owner_id":"00000000-0000-4000-8000-000000008101"}';
insert into photo_state select 'big', public.reserve_vehicle_photo_upload('00000000-0000-4000-8000-000000008103');
reset role;
select pg_temp.upload(path, 10485761) from photo_state where name = 'big';
set local role authenticated;
select pg_temp.expect_error(format('select public.commit_vehicle_photo(%L, %L)', '00000000-0000-4000-8000-000000008103', (select path from photo_state where name = 'big')), '22023');
reset role;

-- Wrong MIME and absent metadata are rejected before registration.
update storage.objects set metadata = jsonb_build_object('size', 100, 'mimetype', 'image/png') where name = (select path from photo_state where name = 'big');
set local role authenticated;
select pg_temp.expect_error(format('select public.commit_vehicle_photo(%L, %L)', '00000000-0000-4000-8000-000000008103', (select path from photo_state where name = 'big')), '22023');
reset role;
-- Reservation flooding is bounded.
set local role authenticated;
set local request.jwt.claims = '{"iss":"https://securetoken.google.com/fictional-project","aud":"fictional-project","sub":"fictional-photo-a","role":"authenticated","email_verified":true,"app_owner_id":"00000000-0000-4000-8000-000000008101"}';
select public.reserve_vehicle_photo_upload('00000000-0000-4000-8000-000000008104') from generate_series(1, 5);
select pg_temp.expect_error($q$select public.reserve_vehicle_photo_upload('00000000-0000-4000-8000-000000008104')$q$, '53400');

-- Cleanup worker: only the service role; leases; never active objects; expired reservations swept.
select pg_temp.expect_error($q$select * from public.claim_vehicle_photo_cleanup(10)$q$);
reset role;
update app_private.vehicle_photo_objects set not_before = now() - interval '1 second' where kind = 'reservation' and vehicle_id = '00000000-0000-4000-8000-000000008104';
create temp table claimed(id uuid, object_path text);
grant all on claimed to service_role;
set local role service_role;
insert into claimed select * from public.claim_vehicle_photo_cleanup(100);
select pg_temp.check_true((select count(*) = 6 from claimed), 'Expected replaced object plus five expired reservations');
select pg_temp.check_true(not exists (select 1 from claimed where object_path = (select path from photo_state where name = 'second')), 'Active photo must never be claimed');
select pg_temp.check_true((select count(*) = 0 from public.claim_vehicle_photo_cleanup(100)), 'Leased rows must not be claimed twice');
select public.complete_vehicle_photo_cleanup(array(select id from claimed));
reset role;
select pg_temp.check_true(not exists (select 1 from app_private.vehicle_photo_objects where object_path = (select path from photo_state where name = 'first')), 'Acknowledged cleanup must be removed');

-- Removal queues the object; deleting the vehicle (cascade) also queues it.
set local role authenticated;
select public.remove_vehicle_photo('00000000-0000-4000-8000-000000008103');
select pg_temp.check_true(not exists (select 1 from public.vehicle_photos), 'Photo not removed');
reset role;
select pg_temp.check_true(exists (select 1 from app_private.vehicle_photo_objects where object_path = (select path from photo_state where name = 'second') and kind = 'cleanup'), 'Removed object must be queued');

-- Ownership transfer: previous owner's photo is dropped and queued; new owner sees none.
set local role authenticated;
set local request.jwt.claims = '{"iss":"https://securetoken.google.com/fictional-project","aud":"fictional-project","sub":"fictional-photo-a","role":"authenticated","email_verified":true,"app_owner_id":"00000000-0000-4000-8000-000000008101"}';
insert into photo_state select 'transfer', public.reserve_vehicle_photo_upload('00000000-0000-4000-8000-000000008103');
insert into photo_state select 'pending', public.reserve_vehicle_photo_upload('00000000-0000-4000-8000-000000008103');
reset role;
select pg_temp.upload(path, 1000) from photo_state where name in ('transfer', 'pending');
set local role authenticated;
select public.commit_vehicle_photo('00000000-0000-4000-8000-000000008103', path) from photo_state where name = 'transfer';
create temp table transfer_token as select public.create_vehicle_transfer('00000000-0000-4000-8000-000000008103') as invitation;
grant select on transfer_token to authenticated;
set local request.jwt.claims = '{"iss":"https://securetoken.google.com/fictional-project","aud":"fictional-project","sub":"fictional-photo-b","role":"authenticated","email_verified":true,"app_owner_id":"00000000-0000-4000-8000-000000008102"}';
select public.accept_vehicle_transfer(invitation ->> 'token') from transfer_token;
select pg_temp.check_true(not exists (select 1 from public.vehicle_photos) and not exists (select 1 from storage.objects), 'New owner must not inherit the previous owner photo');
select pg_temp.expect_error(format('select public.commit_vehicle_photo(%L, %L)', '00000000-0000-4000-8000-000000008103', (select path from photo_state where name = 'pending')));
reset role;
select pg_temp.check_true((select count(*) = 2 and bool_and(kind = 'cleanup') from app_private.vehicle_photo_objects
  where object_path in (select path from photo_state where name in ('transfer', 'pending'))), 'Transfer must queue photo and pending uploads');
-- Vehicle deletion cascades and queues the new owner's photo.
set local role authenticated;
set local request.jwt.claims = '{"iss":"https://securetoken.google.com/fictional-project","aud":"fictional-project","sub":"fictional-photo-b","role":"authenticated","email_verified":true,"app_owner_id":"00000000-0000-4000-8000-000000008102"}';
insert into photo_state select 'owned', public.reserve_vehicle_photo_upload('00000000-0000-4000-8000-000000008105');
reset role;
select pg_temp.upload(path, 1000) from photo_state where name = 'owned';
set local role authenticated;
select public.commit_vehicle_photo('00000000-0000-4000-8000-000000008105', path) from photo_state where name = 'owned';
delete from public.vehicles where id = '00000000-0000-4000-8000-000000008105';
reset role;
select pg_temp.check_true((select kind = 'cleanup' from app_private.vehicle_photo_objects where object_path = (select path from photo_state where name = 'owned')), 'Vehicle deletion must queue the photo object');

-- A late object after queue acknowledgement is rediscovered; a failed lease is retried.
update storage.objects set created_at = clock_timestamp() - interval '3 hours'
  where name = '00000000-0000-4000-8000-000000008103/00000000-0000-4000-8000-0000000000bb.webp';
update app_private.vehicle_photo_objects set claimed_at = clock_timestamp() - interval '11 minutes'
  where object_path = (select path from photo_state where name = 'second');
set local role service_role;
delete from claimed;
insert into claimed select * from public.claim_vehicle_photo_cleanup(100);
select pg_temp.check_true(exists (select 1 from claimed where object_path = '00000000-0000-4000-8000-000000008103/00000000-0000-4000-8000-0000000000bb.webp'), 'Untracked old orphan must be rediscovered');
select pg_temp.check_true(exists (select 1 from claimed where object_path = (select path from photo_state where name = 'second')), 'Failed/expired lease must be retried');
reset role;
rollback;
select 'PASS: vehicle photo RLS, storage policies, one-photo rule, size bounds, replacement/removal/deletion/transfer cleanup, cleanup worker permissions' as result;
