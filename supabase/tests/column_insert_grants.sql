-- Disposable test database only: fictional fixtures and simulated claims.
-- Clients may insert only the columns the app writes; server-managed columns are refused.
begin;
update app_private.firebase_config set project_id = 'fictional-project' where singleton;
insert into app_private.app_users(id) values ('00000000-0000-4000-8000-0000000e8001');
insert into app_private.firebase_identities(firebase_uid, owner_id) values ('fictional-columns-1', '00000000-0000-4000-8000-0000000e8001');
insert into app_private.firebase_provisioning_approvals(firebase_uid) values ('fictional-columns-1');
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

-- Grants: no table-level INSERT, no INSERT on server-managed columns, anon has nothing.
select pg_temp.check_true(not has_table_privilege('authenticated', 'public.vehicles', 'insert')
  and not has_table_privilege('authenticated', 'public.vehicle_maintenance_items', 'insert')
  and not has_column_privilege('authenticated', 'public.vehicles', 'id', 'insert')
  and not has_column_privilege('authenticated', 'public.vehicles', 'ownership_epoch', 'insert')
  and not has_column_privilege('authenticated', 'public.vehicles', 'created_at', 'insert')
  and not has_column_privilege('authenticated', 'public.vehicles', 'updated_at', 'insert')
  and not has_column_privilege('authenticated', 'public.vehicle_maintenance_items', 'id', 'insert')
  and not has_column_privilege('authenticated', 'public.vehicle_maintenance_items', 'created_at', 'insert')
  and not has_column_privilege('authenticated', 'public.vehicle_maintenance_items', 'updated_at', 'insert')
  and has_column_privilege('authenticated', 'public.vehicles', 'vin', 'insert')
  and has_column_privilege('authenticated', 'public.vehicle_maintenance_items', 'last_completed_mileage', 'insert')
  and not has_any_column_privilege('anon', 'public.vehicles', 'insert')
  and not has_any_column_privilege('anon', 'public.vehicle_maintenance_items', 'insert'),
  'Unexpected INSERT grants');

set local role authenticated;
select set_config('request.jwt.claims', '{"iss":"https://securetoken.google.com/fictional-project","aud":"fictional-project","sub":"fictional-columns-1","role":"authenticated","email_verified":true,"app_owner_id":"00000000-0000-4000-8000-0000000e8001"}', true);
-- Forged server-managed columns are refused.
select pg_temp.expect_error($q$insert into public.vehicles(owner_id, type, make, model, year, engine, mileage, ownership_epoch)
  values ('00000000-0000-4000-8000-0000000e8001', 'car', 'Fictional', 'Forged epoch', 2020, 'Example', 0, 7)$q$);
select pg_temp.expect_error($q$insert into public.vehicles(id, owner_id, type, make, model, year, engine, mileage)
  values ('00000000-0000-4000-8000-0000000e8002', '00000000-0000-4000-8000-0000000e8001', 'car', 'Fictional', 'Forged id', 2020, 'Example', 0)$q$);
select pg_temp.expect_error($q$insert into public.vehicles(owner_id, type, make, model, year, engine, mileage, created_at)
  values ('00000000-0000-4000-8000-0000000e8001', 'car', 'Fictional', 'Backdated', 2020, 'Example', 0, '2000-01-01')$q$);
-- The app's own payload still works (saveVehicle).
insert into public.vehicles(owner_id, type, make, model, year, engine, mileage, license_plate, vin)
  values ('00000000-0000-4000-8000-0000000e8001', 'car', 'Fictional', 'Column grants', 2020, 'Example', 1000, 'AB-12-CD', null);
select pg_temp.check_true((select count(*) = 1 and bool_and(ownership_epoch = 0) from public.vehicles where model = 'Column grants'),
  'Normal vehicle insert failed or epoch not defaulted');
-- Maintenance: forged id/timestamps refused, app payload works (saveMaintenance).
select pg_temp.expect_error(format($q$insert into public.vehicle_maintenance_items(id, vehicle_id, name, interval_km)
  values ('00000000-0000-4000-8000-0000000e8003', %L, 'Forged id', 1000)$q$,
  (select id from public.vehicles where model = 'Column grants')));
select pg_temp.expect_error(format($q$insert into public.vehicle_maintenance_items(vehicle_id, name, interval_km, created_at)
  values (%L, 'Backdated', 1000, '2000-01-01')$q$,
  (select id from public.vehicles where model = 'Column grants')));
insert into public.vehicle_maintenance_items(vehicle_id, name, interval_km, interval_months, enabled, history_status,
  last_completed_date, last_completed_mileage)
  select id, 'Fictional oil change', 10000, 12, true, 'known', current_date, 500 from public.vehicles where model = 'Column grants';
select pg_temp.check_true((select count(*) = 1 from public.vehicle_maintenance_items where name = 'Fictional oil change'),
  'Normal maintenance insert failed');
reset role;
rollback;
select 'PASS: client INSERT limited to app-written columns; forged id/ownership_epoch/created_at refused; normal inserts work' as result;
