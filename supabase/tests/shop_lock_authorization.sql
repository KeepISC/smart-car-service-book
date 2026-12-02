-- Disposable test database only: fictional fixtures and simulated claims.
-- Shop/ownership RPCs authorize before locking the vehicle row: a caller with no
-- relationship to a vehicle gets the same SQLSTATE and message for an existing vehicle
-- as for a random UUID. Legitimate owner/shop paths keep working.
begin;
update app_private.firebase_config set project_id = 'fictional-project' where singleton;
insert into app_private.app_users(id) select ('00000000-0000-4000-8000-0000000e' || n)::uuid from generate_series(7001, 7003) n;
insert into app_private.firebase_identities(firebase_uid, owner_id)
  select 'fictional-lock-' || n, ('00000000-0000-4000-8000-0000000e' || n)::uuid from generate_series(7001, 7003) n;
insert into app_private.firebase_provisioning_approvals(firebase_uid) select 'fictional-lock-' || n from generate_series(7001, 7003) n;
-- e7001 owns both vehicles; e7002 administers shop e7021; e7003 administers only shop e7022.
insert into app_private.repair_shops(id, name, subscription_status, subscription_starts_at, subscription_ends_at) values
  ('00000000-0000-4000-8000-0000000e7021', 'Fictional Lock Alpha', 'active', clock_timestamp() - interval '1 day', clock_timestamp() + interval '1 day'),
  ('00000000-0000-4000-8000-0000000e7022', 'Fictional Lock Beta', 'active', clock_timestamp() - interval '1 day', clock_timestamp() + interval '1 day');
insert into app_private.repair_shop_staff(shop_id, user_id, role, active) values
  ('00000000-0000-4000-8000-0000000e7021', '00000000-0000-4000-8000-0000000e7002', 'admin', true),
  ('00000000-0000-4000-8000-0000000e7022', '00000000-0000-4000-8000-0000000e7003', 'admin', true);
insert into public.vehicles(id, owner_id, type, make, model, year, engine, mileage) values
  ('00000000-0000-4000-8000-0000000e7011', '00000000-0000-4000-8000-0000000e7001', 'car', 'Fictional', 'Lock connected', 2020, 'Example', 20000),
  ('00000000-0000-4000-8000-0000000e7012', '00000000-0000-4000-8000-0000000e7001', 'car', 'Fictional', 'Lock pending', 2020, 'Example', 20000);
insert into public.vehicle_maintenance_items(id, vehicle_id, name, interval_km, history_status, last_completed_mileage) values
  ('00000000-0000-4000-8000-0000000e7041', '00000000-0000-4000-8000-0000000e7011', 'Fictional due item', 10000, 'known', 0);
insert into app_private.vehicle_shop_authorizations(id, shop_id, vehicle_id, ownership_epoch, initiated_by, status,
  approved_by, approved_at, can_create_records) values
  ('00000000-0000-4000-8000-0000000e7031', '00000000-0000-4000-8000-0000000e7021', '00000000-0000-4000-8000-0000000e7011', 0, 'owner',
   'approved', '00000000-0000-4000-8000-0000000e7001', clock_timestamp(), true);
insert into app_private.vehicle_shop_authorizations(id, shop_id, vehicle_id, ownership_epoch, initiated_by, status, created_at, expires_at) values
  ('00000000-0000-4000-8000-0000000e7032', '00000000-0000-4000-8000-0000000e7021', '00000000-0000-4000-8000-0000000e7012', 0, 'owner',
   'pending', now(), now() + interval '1 day');

create function pg_temp.check_true(ok boolean, message text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception '%', message; end if; end; $$;
create function pg_temp.actor(n integer) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('iss', 'https://securetoken.google.com/fictional-project',
    'aud', 'fictional-project', 'sub', 'fictional-lock-' || n, 'role', 'authenticated', 'email_verified', true,
    'app_owner_id', '00000000-0000-4000-8000-0000000e' || n)::text, true)::void;
$$;
create function pg_temp.error_of(statement text) returns text language plpgsql as $$
begin
  begin execute statement;
  exception when others then return sqlstate || ' ' || sqlerrm;
  end;
  return 'no error';
end; $$;
-- %1$s is replaced by an existing vehicle, then by a UUID that matches no vehicle.
create function pg_temp.same_denial(template text) returns void language plpgsql as $$
declare
  existing text := pg_temp.error_of(format(template, '00000000-0000-4000-8000-0000000e7011', '00000000-0000-4000-8000-0000000e7012'));
  missing text := pg_temp.error_of(format(template, '00000000-0000-4000-8000-0000000e7099', '00000000-0000-4000-8000-0000000e7099'));
begin
  if existing is distinct from missing or existing not like '42501 %' then
    raise exception 'Denial differs for existing vehicle [%] and random UUID [%]: %', existing, missing, template;
  end if;
end; $$;

select pg_temp.check_true(not has_function_privilege('authenticated', 'app_private.shop_vehicle_access_allowed(uuid,uuid,uuid,boolean)', 'execute')
  and not has_function_privilege('anon', 'app_private.shop_vehicle_access_allowed(uuid,uuid,uuid,boolean)', 'execute'),
  'Access helper must not be client-callable');

set local role authenticated;
-- A stranger (admin of an unrelated shop) learns nothing and locks nothing.
select pg_temp.actor(7003);
select pg_temp.same_denial($q$select public.request_vehicle_shop_authorization('%1$s', '00000000-0000-4000-8000-0000000e7021')$q$);
select pg_temp.same_denial($q$select public.approve_vehicle_shop_authorization('%1$s', '00000000-0000-4000-8000-0000000e7031', true)$q$);
select pg_temp.same_denial($q$select public.create_repair_shop_service_visit('00000000-0000-4000-8000-0000000e7021', '%1$s', '{}'::jsonb)$q$);
select pg_temp.same_denial($q$select public.revoke_vehicle_shop_authorization('%1$s', '00000000-0000-4000-8000-0000000e7031')$q$);
select pg_temp.same_denial($q$select public.resolve_vehicle_shop_request('%2$s', '00000000-0000-4000-8000-0000000e7032', 'declined')$q$);
select pg_temp.same_denial($q$select public.send_shop_maintenance_reminder('00000000-0000-4000-8000-0000000e7021', '%1$s', '00000000-0000-4000-8000-0000000e7041')$q$);
select pg_temp.same_denial($q$select public.review_owner_shop_request('%2$s', '00000000-0000-4000-8000-0000000e7032', 'accepted')$q$);
select pg_temp.same_denial($q$select public.get_repair_shop_vehicle('00000000-0000-4000-8000-0000000e7021', '%1$s')$q$);
-- The owner and a non-member shop admin get the same uniform denials on shop-side RPCs.
select pg_temp.actor(7001);
select pg_temp.same_denial($q$select public.get_repair_shop_vehicle('00000000-0000-4000-8000-0000000e7021', '%1$s')$q$);
select pg_temp.same_denial($q$select public.review_owner_shop_request('%2$s', '00000000-0000-4000-8000-0000000e7032', 'accepted')$q$);

-- Legitimate paths are unchanged.
select pg_temp.actor(7002);
select pg_temp.check_true(public.get_repair_shop_vehicle('00000000-0000-4000-8000-0000000e7021', '00000000-0000-4000-8000-0000000e7011')
  -> 'vehicle' ->> 'id' = '00000000-0000-4000-8000-0000000e7011', 'Connected shop lost vehicle access');
select public.review_owner_shop_request('00000000-0000-4000-8000-0000000e7012', '00000000-0000-4000-8000-0000000e7032', 'accepted');
select pg_temp.actor(7001);
select pg_temp.check_true(public.request_vehicle_shop_authorization('00000000-0000-4000-8000-0000000e7011', '00000000-0000-4000-8000-0000000e7021')
  = '00000000-0000-4000-8000-0000000e7031', 'Owner request must return the open authorization');
select public.resolve_vehicle_shop_request('00000000-0000-4000-8000-0000000e7012', '00000000-0000-4000-8000-0000000e7032', 'cancelled');
-- A shop admin may still open a shop-initiated request for a vehicle (existing design).
select pg_temp.actor(7003);
select pg_temp.check_true(public.request_vehicle_shop_authorization('00000000-0000-4000-8000-0000000e7011', '00000000-0000-4000-8000-0000000e7022')
  is not null, 'Shop-initiated request broken');
select pg_temp.actor(7001);
select public.revoke_vehicle_shop_authorization('00000000-0000-4000-8000-0000000e7011', '00000000-0000-4000-8000-0000000e7031');
reset role;
select pg_temp.check_true((select shop_accepted_at is not null and status = 'cancelled' from app_private.vehicle_shop_authorizations
  where id = '00000000-0000-4000-8000-0000000e7032'), 'Review/resolve outcome missing');
select pg_temp.check_true((select status = 'revoked' from app_private.vehicle_shop_authorizations
  where id = '00000000-0000-4000-8000-0000000e7031'), 'Owner revocation failed');
select pg_temp.check_true((select count(*) = 1 from app_private.vehicle_shop_authorizations
  where vehicle_id = '00000000-0000-4000-8000-0000000e7011' and shop_id = '00000000-0000-4000-8000-0000000e7022'
    and initiated_by = 'shop' and status = 'pending'), 'Shop-initiated request missing');
rollback;
select 'PASS: shop/ownership RPCs authorize before locking and deny strangers identically for existing and random vehicles; legitimate paths unchanged' as result;
