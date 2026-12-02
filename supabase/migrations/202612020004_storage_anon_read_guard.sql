-- The restrictive vehicle-photos read guard on storage.objects applied to anon AND
-- authenticated and called public.current_app_owner(), which anon may not execute.
-- PostgreSQL checks EXECUTE when the query plan is initialized, so every anonymous
-- read of storage.objects (any bucket) failed with "permission denied for function".
-- Split the guard by role: anon is simply excluded from the bucket without calling the
-- function; the authenticated guard is unchanged. Bucket access for anon stays denied.
--
-- Rollback (manual):
--   begin;
--   drop policy if exists vehicle_photos_read_guard_anon on storage.objects;
--   drop policy if exists vehicle_photos_read_guard on storage.objects;
--   create policy vehicle_photos_read_guard on storage.objects as restrictive for select to anon, authenticated
--     using (bucket_id <> 'vehicle-photos' or exists (
--       select 1 from public.vehicle_photos p join public.vehicles v on v.id = p.vehicle_id
--       where p.object_path = name and v.owner_id = (select public.current_app_owner())
--     ));
--   commit;
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

drop policy if exists vehicle_photos_read_guard on storage.objects;
drop policy if exists vehicle_photos_read_guard_anon on storage.objects;
create policy vehicle_photos_read_guard_anon on storage.objects as restrictive for select to anon
  using (bucket_id <> 'vehicle-photos');
create policy vehicle_photos_read_guard on storage.objects as restrictive for select to authenticated
  using (bucket_id <> 'vehicle-photos' or exists (
    select 1 from public.vehicle_photos p join public.vehicles v on v.id = p.vehicle_id
    where p.object_path = name and v.owner_id = (select public.current_app_owner())
  ));
commit;
