begin;

-- Vehicle profile photos. Objects live in a PRIVATE bucket and are written only by the
-- trusted server (service role) after it validates and re-encodes the image. Browsers can
-- never upload or delete storage objects directly, so unvalidated content cannot be stored.
-- Reads require a registered vehicle_photos row for a vehicle the caller currently owns,
-- so guessed paths, unregistered objects and previous owners get nothing.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('vehicle-photos', 'vehicle-photos', false, 10485760, array['image/webp'])
on conflict (id) do update set public = false, file_size_limit = 10485760,
  allowed_mime_types = array['image/webp'];

-- Single source of truth for storage objects awaiting creation confirmation or deletion.
-- kind = 'reservation': server-issued upload path, not yet committed (expires at not_before).
-- kind = 'cleanup': object no longer referenced; the server worker removes it through the
-- Storage API (never delete storage.objects rows in SQL: the underlying file would remain).
create table app_private.vehicle_photo_objects (
  id uuid primary key default gen_random_uuid(),
  vehicle_id uuid not null,
  object_path text not null unique check (object_path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.webp$'),
  kind text not null check (kind in ('reservation', 'cleanup')),
  not_before timestamptz not null default now(),
  claimed_at timestamptz
);
create index vehicle_photo_objects_vehicle_idx on app_private.vehicle_photo_objects (vehicle_id);
alter table app_private.vehicle_photo_objects enable row level security;
alter table app_private.vehicle_photo_objects force row level security;
revoke all on app_private.vehicle_photo_objects from public, anon, authenticated;

-- At most one active photo per vehicle (primary key). Ownership is always derived from the
-- vehicle row, never stored here, so it cannot drift from vehicle ownership.
create table public.vehicle_photos (
  vehicle_id uuid primary key references public.vehicles(id) on delete cascade,
  object_path text not null unique,
  content_type text not null default 'image/webp' check (content_type = 'image/webp'),
  byte_size bigint not null check (byte_size > 0 and byte_size <= 10485760),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (starts_with(object_path, vehicle_id::text || '/') and object_path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.webp$')
);
alter table public.vehicle_photos enable row level security;
alter table public.vehicle_photos force row level security;
revoke all on public.vehicle_photos from public, anon, authenticated;
grant select on public.vehicle_photos to authenticated;
create policy vehicle_photos_select_owner on public.vehicle_photos for select to authenticated
  using (exists (select 1 from public.vehicles v
    where v.id = vehicle_id and v.owner_id = (select public.current_app_owner())));

-- Every photo reference that disappears (replace, remove, vehicle delete, ownership transfer)
-- queues its object for deletion in the same transaction, so no object is orphaned.
create function app_private.queue_vehicle_photo_cleanup() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into app_private.vehicle_photo_objects(vehicle_id, object_path, kind)
    values (old.vehicle_id, old.object_path, 'cleanup')
    on conflict (object_path) do update set kind = 'cleanup', not_before = now(), claimed_at = null;
  return null;
end;
$$;
revoke all on function app_private.queue_vehicle_photo_cleanup() from public, anon, authenticated;
create trigger vehicle_photos_cleanup_delete after delete on public.vehicle_photos
  for each row execute function app_private.queue_vehicle_photo_cleanup();
create trigger vehicle_photos_cleanup_replace after update of object_path on public.vehicle_photos
  for each row when (old.object_path is distinct from new.object_path)
  execute function app_private.queue_vehicle_photo_cleanup();

-- A transfer keeps access tied to the vehicle's current owner, but the photo itself is the
-- previous owner's private content (plates, locations, people). Drop it on owner change and
-- expire pending uploads so the new owner never sees it and old upload paths become useless.
-- Runs inside the transfer's vehicle row lock (vehicle -> photo -> queue ordering).
create function app_private.reset_vehicle_photo_on_transfer() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.vehicle_photos where vehicle_id = new.id;
  update app_private.vehicle_photo_objects set kind = 'cleanup', not_before = now(), claimed_at = null
    where vehicle_id = new.id and kind = 'reservation';
  return null;
end;
$$;
revoke all on function app_private.reset_vehicle_photo_on_transfer() from public, anon, authenticated;
create trigger vehicles_photo_reset_on_transfer after update of owner_id on public.vehicles
  for each row when (old.owner_id is distinct from new.owner_id)
  execute function app_private.reset_vehicle_photo_on_transfer();

-- Server step 1 (user JWT): authorize the owner and issue the only path that may be used.
create function public.reserve_vehicle_photo_upload(p_vehicle_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := public.current_app_owner();
  new_path text;
begin
  if actor is null or not exists (
    select 1 from public.vehicles v where v.id = p_vehicle_id and v.owner_id = actor for update
  ) then
    raise exception 'Vehicle is unavailable or access is denied' using errcode = '42501';
  end if;
  -- Bound queue growth from repeated abandoned uploads.
  if (select count(*) from app_private.vehicle_photo_objects
      where vehicle_id = p_vehicle_id and kind = 'reservation') >= 5 then
    raise exception 'Too many pending photo uploads' using errcode = '53400';
  end if;
  new_path := p_vehicle_id::text || '/' || gen_random_uuid()::text || '.webp';
  -- An unused reservation is swept after an hour, removing any object left by a failed upload.
  insert into app_private.vehicle_photo_objects(vehicle_id, object_path, kind, not_before)
    values (p_vehicle_id, new_path, 'reservation', now() + interval '1 hour');
  return new_path;
end;
$$;

-- Server step 3 (user JWT): atomically make the uploaded object the single active photo.
create function public.commit_vehicle_photo(p_vehicle_id uuid, p_object_path text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := public.current_app_owner();
  reserved app_private.vehicle_photo_objects;
  object_size bigint;
begin
  -- Lock order: vehicle, then photo/queue rows (same as ownership transfer and deletion).
  if actor is null or not exists (
    select 1 from public.vehicles v where v.id = p_vehicle_id and v.owner_id = actor for update
  ) then
    raise exception 'Vehicle is unavailable or access is denied' using errcode = '42501';
  end if;
  select q.* into reserved from app_private.vehicle_photo_objects q
    where q.object_path = p_object_path and q.vehicle_id = p_vehicle_id
      and q.kind = 'reservation' and q.not_before > clock_timestamp()
      and q.claimed_at is null for update;
  if not found then
    raise exception 'Photo upload is unavailable or access is denied' using errcode = '42501';
  end if;
  -- Trust storage metadata, not caller-supplied sizes.
  select (o.metadata ->> 'size')::bigint into object_size from storage.objects o
    where o.bucket_id = 'vehicle-photos' and o.name = p_object_path
      and o.metadata ->> 'mimetype' = 'image/webp';
  if object_size is null or object_size <= 0 or object_size > 10485760 then
    raise exception 'Photo upload is missing or invalid' using errcode = '22023';
  end if;
  insert into public.vehicle_photos(vehicle_id, object_path, byte_size)
    values (p_vehicle_id, p_object_path, object_size)
    on conflict (vehicle_id) do update
      set object_path = excluded.object_path, byte_size = excluded.byte_size, updated_at = now();
  delete from app_private.vehicle_photo_objects where id = reserved.id;
end;
$$;

create function public.remove_vehicle_photo(p_vehicle_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare actor uuid := public.current_app_owner();
begin
  if actor is null or not exists (
    select 1 from public.vehicles v where v.id = p_vehicle_id and v.owner_id = actor for update
  ) then
    raise exception 'Vehicle is unavailable or access is denied' using errcode = '42501';
  end if;
  delete from public.vehicle_photos where vehicle_id = p_vehicle_id;
end;
$$;

-- Server cleanup worker (service role only): lease due objects, delete via Storage API,
-- then acknowledge. Leases expire so a crashed worker's batch is retried.
create function public.claim_vehicle_photo_cleanup(p_limit integer default 50)
returns table (id uuid, object_path text)
language plpgsql security definer set search_path = '' as $$
begin
  -- Recover late-arriving writes even if an expired reservation was already acknowledged.
  -- Only database-issued paths, old objects, and no live reference/reservation qualify.
  insert into app_private.vehicle_photo_objects(vehicle_id, object_path, kind)
    select split_part(o.name, '/', 1)::uuid, o.name, 'cleanup'
    from storage.objects o where o.bucket_id = 'vehicle-photos'
      and o.created_at < clock_timestamp() - interval '2 hours'
      and o.name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$'
      and not exists (select 1 from public.vehicle_photos p where p.object_path = o.name)
      and not exists (select 1 from app_private.vehicle_photo_objects q where q.object_path = o.name)
    order by o.created_at limit greatest(1, least(coalesce(p_limit, 50), 100))
    on conflict on constraint vehicle_photo_objects_object_path_key do nothing;
  return query
    with due as (
      select q.id from app_private.vehicle_photo_objects q
      where q.not_before <= clock_timestamp()
        and (q.claimed_at is null or q.claimed_at < clock_timestamp() - interval '10 minutes')
        and not exists (select 1 from public.vehicle_photos p where p.object_path = q.object_path)
      order by q.not_before limit greatest(1, least(coalesce(p_limit, 50), 100))
      for update skip locked
    )
    update app_private.vehicle_photo_objects q set claimed_at = now()
      from due where q.id = due.id returning q.id, q.object_path;
end;
$$;

create function public.complete_vehicle_photo_cleanup(p_ids uuid[]) returns void
language sql security definer set search_path = '' as $$
  delete from app_private.vehicle_photo_objects
    where id = any (p_ids) and claimed_at is not null;
$$;

revoke all on function public.reserve_vehicle_photo_upload(uuid), public.commit_vehicle_photo(uuid, text),
  public.remove_vehicle_photo(uuid), public.claim_vehicle_photo_cleanup(integer),
  public.complete_vehicle_photo_cleanup(uuid[]) from public, anon, authenticated;
grant execute on function public.reserve_vehicle_photo_upload(uuid), public.commit_vehicle_photo(uuid, text),
  public.remove_vehicle_photo(uuid) to authenticated;
grant execute on function public.claim_vehicle_photo_cleanup(integer),
  public.complete_vehicle_photo_cleanup(uuid[]) to service_role;

-- Storage RLS: read-only for the current owner of a registered photo. No insert/update/delete
-- policies exist for client roles; the service role bypasses RLS for validated writes.
create policy vehicle_photos_read_owner on storage.objects for select to authenticated
  using (bucket_id = 'vehicle-photos' and exists (
    select 1 from public.vehicle_photos p join public.vehicles v on v.id = p.vehicle_id
    where p.object_path = name and v.owner_id = (select public.current_app_owner())
  ));

-- Guard this bucket even if another feature installs a broad permissive Storage policy.
create policy vehicle_photos_read_guard on storage.objects as restrictive for select to anon, authenticated
  using (bucket_id <> 'vehicle-photos' or exists (
    select 1 from public.vehicle_photos p join public.vehicles v on v.id = p.vehicle_id
    where p.object_path = name and v.owner_id = (select public.current_app_owner())
  ));
create policy vehicle_photos_insert_guard on storage.objects as restrictive for insert to anon, authenticated
  with check (bucket_id <> 'vehicle-photos');
create policy vehicle_photos_update_guard on storage.objects as restrictive for update to anon, authenticated
  using (bucket_id <> 'vehicle-photos') with check (bucket_id <> 'vehicle-photos');
create policy vehicle_photos_delete_guard on storage.objects as restrictive for delete to anon, authenticated
  using (bucket_id <> 'vehicle-photos');

commit;
