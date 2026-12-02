-- Authorize before locking: shop/ownership RPCs previously took a FOR UPDATE / FOR SHARE
-- lock (or a no-op UPDATE row version) on public.vehicles BEFORE checking that the caller
-- owns the vehicle or belongs to the relevant shop. Any recognized user could therefore
-- block another owner's vehicle row and, from differing errors, learn whether a vehicle
-- UUID exists. Each function below now runs a non-locking check with the same predicate
-- first and raises the same error as for a missing vehicle. The original locked re-checks
-- are kept unchanged after the lock, so concurrent revocation/transfer is still caught.
-- Bodies are copied from the latest definitions:
--   public.request_vehicle_shop_authorization, public.approve_vehicle_shop_authorization,
--   public.create_repair_shop_service_visit       <- 202610140003 (wrappers)
--   public.revoke_vehicle_shop_authorization, app_private.lock_shop_vehicle <- 202610140001
--   public.resolve_vehicle_shop_request            <- 202610140002
--   public.send_shop_maintenance_reminder          <- 202610140004
--   public.review_owner_shop_request               <- 202610140006
-- New helper: app_private.shop_vehicle_access_allowed (no client grants).
-- Signatures, SECURITY DEFINER, search_path and grants are unchanged.
--
-- Rollback (manual): re-run the CREATE OR REPLACE bodies of the functions listed above
-- from the migrations named, then
--   drop function if exists app_private.shop_vehicle_access_allowed(uuid, uuid, uuid, boolean);
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Same predicate as the locked check in lock_shop_vehicle plus the shop membership
-- that lock_repair_shop(p_shop_id, false, ...) requires. Takes no row locks.
create or replace function app_private.shop_vehicle_access_allowed(p_shop_id uuid, p_vehicle_id uuid, p_actor uuid, p_create boolean)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.vehicles v
      join app_private.vehicle_shop_authorizations a on a.vehicle_id = v.id
      join app_private.repair_shop_staff m on m.shop_id = a.shop_id
    where v.id = p_vehicle_id and a.shop_id = p_shop_id and a.status = 'approved'
      and a.ownership_epoch = v.ownership_epoch and a.approved_by = v.owner_id
      and (not p_create or a.can_create_records)
      and m.user_id = p_actor and m.active);
$$;
revoke all on function app_private.shop_vehicle_access_allowed(uuid, uuid, uuid, boolean) from public, anon, authenticated;

create or replace function app_private.lock_shop_vehicle(p_shop_id uuid, p_vehicle_id uuid, p_create boolean)
returns app_private.vehicle_shop_authorizations language plpgsql security definer set search_path = '' as $$
declare vehicle public.vehicles; grant_record app_private.vehicle_shop_authorizations;
begin
  if not app_private.shop_vehicle_access_allowed(p_shop_id, p_vehicle_id, app_private.repair_shop_actor(), p_create) then
    raise exception 'Vehicle is unavailable or access is denied' using errcode = '42501';
  end if;
  if p_create then
    -- Match existing Service History mileage/serialization guards.
    update public.vehicles v set mileage = v.mileage where v.id = p_vehicle_id returning v.* into vehicle;
  else
    select v.* into vehicle from public.vehicles v where v.id = p_vehicle_id for share;
  end if;
  if vehicle.id is null then raise exception 'Vehicle is unavailable or access is denied' using errcode = '42501'; end if;
  perform app_private.lock_repair_shop(p_shop_id, false, false);
  select a.* into grant_record from app_private.vehicle_shop_authorizations a
    where a.shop_id = p_shop_id and a.vehicle_id = p_vehicle_id and a.status = 'approved'
      and a.ownership_epoch = vehicle.ownership_epoch and a.approved_by = vehicle.owner_id
      and (not p_create or a.can_create_records);
  if not found then raise exception 'Vehicle is unavailable or access is denied' using errcode = '42501'; end if;
  return grant_record;
end;
$$;

create or replace function public.request_vehicle_shop_authorization(p_vehicle_id uuid, p_shop_id uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare result uuid; actor uuid;
begin
  actor := app_private.repair_shop_actor();
  -- Owner, or an active admin of the requesting shop (base re-checks under lock).
  if not exists (select 1 from public.vehicles v where v.id = p_vehicle_id and (v.owner_id = actor
      or exists (select 1 from app_private.repair_shop_staff m
        where m.shop_id = p_shop_id and m.user_id = actor and m.active and m.role = 'admin'))) then
    raise exception 'Vehicle is unavailable or access is denied' using errcode = '42501';
  end if;
  perform 1 from public.vehicles where id = p_vehicle_id for update;
  perform app_private.require_shop_access(p_shop_id);
  result := app_private.base_request_vehicle_shop_authorization(p_vehicle_id, p_shop_id);
  perform app_private.require_shop_access(p_shop_id);
  return result;
end;
$$;

create or replace function public.approve_vehicle_shop_authorization(p_vehicle_id uuid, p_authorization_id uuid, p_can_create_records boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare shop app_private.repair_shops; shop_id uuid; actor uuid;
begin
  actor := app_private.repair_shop_actor();
  -- Only the current owner approves (base re-checks under lock).
  if not exists (select 1 from public.vehicles v where v.id = p_vehicle_id and v.owner_id = actor) then
    raise exception 'Vehicle is unavailable or access is denied' using errcode = '42501';
  end if;
  perform 1 from public.vehicles where id = p_vehicle_id for update;
  select a.shop_id into shop_id from app_private.vehicle_shop_authorizations a where a.id = p_authorization_id and a.vehicle_id = p_vehicle_id;
  if not found then raise exception 'Authorization is unavailable' using errcode = '42501'; end if;
  shop := app_private.require_shop_access(shop_id, true);
  perform app_private.base_approve_vehicle_shop_authorization(p_vehicle_id, p_authorization_id, p_can_create_records);
  if shop.max_connected_vehicles is not null and (select count(*) from app_private.vehicle_shop_authorizations a
    join public.vehicles v on v.id = a.vehicle_id where a.shop_id = shop.id and a.status = 'approved'
      and a.ownership_epoch = v.ownership_epoch and a.approved_by = v.owner_id) > shop.max_connected_vehicles then
    raise exception 'Shop connection limit has been reached' using errcode = '23514';
  end if;
  perform app_private.require_shop_access(shop_id);
end;
$$;

create or replace function public.create_repair_shop_service_visit(p_shop_id uuid, p_vehicle_id uuid, p_payload jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare shop app_private.repair_shops; result uuid; month_start timestamptz; month_end timestamptz; actor uuid;
begin
  actor := app_private.repair_shop_actor();
  if not app_private.shop_vehicle_access_allowed(p_shop_id, p_vehicle_id, actor, true) then
    raise exception 'Vehicle is unavailable or access is denied' using errcode = '42501';
  end if;
  perform 1 from public.vehicles where id = p_vehicle_id for update;
  shop := app_private.require_shop_access(p_shop_id, true);
  perform app_private.lock_shop_vehicle(p_shop_id, p_vehicle_id, true);
  month_start := date_trunc('month', clock_timestamp() at time zone 'UTC') at time zone 'UTC';
  month_end := ((month_start at time zone 'UTC') + interval '1 month') at time zone 'UTC';
  if shop.max_monthly_records is not null and (select count(*) from app_private.repair_shop_service_records r
    where r.shop_id = p_shop_id and r.recorded_at >= month_start and r.recorded_at < month_end) >= shop.max_monthly_records then
    raise exception 'Shop monthly service record limit has been reached' using errcode = '23514';
  end if;
  result := app_private.base_create_repair_shop_service_visit(p_shop_id, p_vehicle_id, p_payload);
  perform app_private.require_shop_access(p_shop_id);
  return result;
end;
$$;

create or replace function public.revoke_vehicle_shop_authorization(p_vehicle_id uuid, p_authorization_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare actor uuid := app_private.repair_shop_actor(); vehicle public.vehicles; grant_record app_private.vehicle_shop_authorizations;
begin
  -- Owner, or an active admin of the authorization's shop (re-checked under lock below).
  if not exists (select 1 from public.vehicles v where v.id = p_vehicle_id and (v.owner_id = actor
      or exists (select 1 from app_private.vehicle_shop_authorizations a
        join app_private.repair_shop_staff m on m.shop_id = a.shop_id
        where a.id = p_authorization_id and a.vehicle_id = v.id and a.ownership_epoch = v.ownership_epoch
          and m.user_id = actor and m.active and m.role = 'admin'))) then
    raise exception 'Vehicle is unavailable or access is denied' using errcode = '42501';
  end if;
  update public.vehicles v set mileage = v.mileage where v.id = p_vehicle_id returning v.* into vehicle;
  if not found then raise exception 'Vehicle is unavailable or access is denied' using errcode = '42501'; end if;
  select a.* into grant_record from app_private.vehicle_shop_authorizations a
    where a.id = p_authorization_id and a.vehicle_id = p_vehicle_id and a.ownership_epoch = vehicle.ownership_epoch;
  if not found then raise exception 'Authorization is unavailable' using errcode = '42501'; end if;
  if vehicle.owner_id <> actor then perform app_private.lock_repair_shop(grant_record.shop_id, true, false); end if;
  update app_private.vehicle_shop_authorizations set status = 'revoked', revoked_at = clock_timestamp()
    where id = p_authorization_id and status in ('pending', 'approved');
  if not found then raise exception 'Authorization is unavailable' using errcode = '42501'; end if;
end;
$$;

create or replace function public.resolve_vehicle_shop_request(p_vehicle_id uuid, p_authorization_id uuid, p_outcome text)
returns void language plpgsql security definer set search_path = '' as $$
declare actor uuid := app_private.repair_shop_actor(); vehicle public.vehicles; grant_record app_private.vehicle_shop_authorizations; is_owner boolean;
begin
  if p_outcome is null or p_outcome not in ('declined', 'cancelled', 'expired') then
    raise exception 'Choose decline, cancel or expiry' using errcode = '22023';
  end if;
  -- Owner, or an active admin of the request's shop (re-checked under lock below).
  if not exists (select 1 from public.vehicles v where v.id = p_vehicle_id and (v.owner_id = actor
      or exists (select 1 from app_private.vehicle_shop_authorizations a
        join app_private.repair_shop_staff m on m.shop_id = a.shop_id
        where a.id = p_authorization_id and a.vehicle_id = v.id and a.ownership_epoch = v.ownership_epoch
          and m.user_id = actor and m.active and m.role = 'admin'))) then
    raise exception 'Vehicle is unavailable or access is denied' using errcode = '42501';
  end if;
  update public.vehicles v set mileage = v.mileage where v.id = p_vehicle_id returning v.* into vehicle;
  if not found then raise exception 'Vehicle is unavailable or access is denied' using errcode = '42501'; end if;
  select a.* into grant_record from app_private.vehicle_shop_authorizations a
    where a.id = p_authorization_id and a.vehicle_id = p_vehicle_id and a.ownership_epoch = vehicle.ownership_epoch;
  if not found or grant_record.status <> 'pending' then raise exception 'Request is unavailable' using errcode = '42501'; end if;
  is_owner := vehicle.owner_id = actor;
  if not is_owner then perform app_private.lock_repair_shop(grant_record.shop_id, true, false); end if;
  if p_outcome = 'expired' then
    if grant_record.expires_at > clock_timestamp() then raise exception 'Request has not expired' using errcode = '22023'; end if;
  elsif grant_record.expires_at <= clock_timestamp()
    or (p_outcome = 'cancelled' and is_owner <> (grant_record.initiated_by = 'owner'))
    or (p_outcome = 'declined' and is_owner = (grant_record.initiated_by = 'owner')) then
    raise exception 'Request is unavailable or access is denied' using errcode = '42501';
  end if;
  update app_private.vehicle_shop_authorizations set status = p_outcome, resolved_at = clock_timestamp()
    where id = p_authorization_id;
end;
$$;

create or replace function public.send_shop_maintenance_reminder(p_shop_id uuid, p_vehicle_id uuid, p_maintenance_item_id uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare vehicle public.vehicles; reminder_id uuid; sent_at timestamptz;
begin
  -- Active shop member with an approved, current grant (re-checked under lock below).
  if not app_private.shop_vehicle_access_allowed(p_shop_id, p_vehicle_id, app_private.repair_shop_actor(), false) then
    raise exception 'Vehicle is unavailable' using errcode = '42501';
  end if;
  -- Vehicle -> exclusive shop -> schedule -> reminder. Row updates serialize
  -- rate limits and reject stale stronger-isolation snapshots, even across vehicles.
  update public.vehicles v set mileage = v.mileage where v.id = p_vehicle_id returning v.* into vehicle;
  if not found then raise exception 'Vehicle is unavailable' using errcode = '42501'; end if;
  perform app_private.lock_repair_shop(p_shop_id, false, true);
  perform app_private.lock_shop_vehicle(p_shop_id, p_vehicle_id, false);
  if not app_private.shop_reminder_is_due(p_vehicle_id, p_maintenance_item_id) then
    raise exception 'Maintenance is not overdue or due soon' using errcode = '23514';
  end if;
  sent_at := clock_timestamp();
  if exists (select 1 from app_private.shop_maintenance_reminders r where r.shop_id = p_shop_id
      and r.vehicle_id = p_vehicle_id and r.maintenance_item_id = p_maintenance_item_id
      and r.created_at > sent_at - interval '7 days')
    or (select count(*) from app_private.shop_maintenance_reminders r where r.vehicle_id = p_vehicle_id
      and r.created_at > sent_at - interval '24 hours') >= 3
    or (select count(*) from app_private.shop_maintenance_reminders r where r.shop_id = p_shop_id
      and r.created_at > sent_at - interval '24 hours') >= 50 then
    raise exception 'Reminder rate limit reached; try again later' using errcode = 'P0001';
  end if;
  -- Check wall-clock entitlement again after any schedule-lock wait.
  perform app_private.require_shop_access(p_shop_id, false);
  insert into app_private.shop_maintenance_reminders(vehicle_id, shop_id, maintenance_item_id, owner_id, ownership_epoch, sender_id, created_at)
    values (p_vehicle_id, p_shop_id, p_maintenance_item_id, vehicle.owner_id, vehicle.ownership_epoch, app_private.repair_shop_actor(), sent_at)
    returning id into reminder_id;
  return reminder_id;
end;
$$;

create or replace function public.review_owner_shop_request(p_vehicle_id uuid,p_authorization_id uuid,p_outcome text) returns void
language plpgsql security definer set search_path = '' as $$
declare vehicle public.vehicles; request app_private.vehicle_shop_authorizations; actor uuid;
begin
  if p_outcome is null or p_outcome not in ('accepted','declined') then raise exception 'Invalid shop response' using errcode='22023'; end if;
  actor:=app_private.repair_shop_actor();
  -- Active admin of the request's shop (re-checked under lock below).
  if not exists (select 1 from public.vehicles v
      join app_private.vehicle_shop_authorizations a on a.vehicle_id=v.id and a.ownership_epoch=v.ownership_epoch
      join app_private.repair_shop_staff m on m.shop_id=a.shop_id
    where v.id=p_vehicle_id and a.id=p_authorization_id and m.user_id=actor and m.active and m.role='admin') then
    raise exception 'Vehicle is unavailable' using errcode='42501';
  end if;
  update public.vehicles v set mileage=v.mileage where v.id=p_vehicle_id returning v.* into vehicle;
  if not found then raise exception 'Vehicle is unavailable' using errcode='42501'; end if;
  select a.* into request from app_private.vehicle_shop_authorizations a where a.id=p_authorization_id and a.vehicle_id=vehicle.id and a.ownership_epoch=vehicle.ownership_epoch;
  if not found then raise exception 'Request is unavailable' using errcode='42501'; end if;
  perform app_private.lock_repair_shop(request.shop_id,true,true);
  if request.initiated_by<>'owner' or request.status<>'pending' or request.expires_at<=clock_timestamp() then
    raise exception 'Request is unavailable' using errcode='42501'; end if;
  if p_outcome='declined' then
    perform public.resolve_vehicle_shop_request(p_vehicle_id,p_authorization_id,'declined');
  else
    -- Acceptance acknowledges the request only: it never grants view/write access.
    update app_private.vehicle_shop_authorizations set shop_accepted_at=coalesce(shop_accepted_at,clock_timestamp()) where id=request.id;
  end if;
  perform app_private.require_shop_access(request.shop_id);
end;
$$;

notify pgrst, 'reload schema';
commit;
