-- Restrict client INSERT on vehicles and vehicle_maintenance_items to the columns the app
-- actually writes (src/services/vehicles.ts saveVehicle, src/services/maintenance.ts
-- saveMaintenance). Server-managed columns (id, ownership_epoch, created_at, updated_at)
-- always take their defaults, so owners can no longer choose ids, forge an ownership
-- epoch or backdate rows. RLS policies are unchanged; SECURITY DEFINER RPCs are unaffected.
-- Revoking the table-level privilege also removes column-level INSERT grants, so this
-- migration can be re-applied safely.
--
-- Rollback (manual):
--   begin;
--   revoke insert on public.vehicles, public.vehicle_maintenance_items from authenticated;
--   grant insert on public.vehicles, public.vehicle_maintenance_items to authenticated;
--   commit;
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

revoke insert on public.vehicles from authenticated;
grant insert (owner_id, type, make, model, year, engine, mileage, license_plate, vin)
  on public.vehicles to authenticated;

revoke insert on public.vehicle_maintenance_items from authenticated;
grant insert (vehicle_id, name, interval_km, interval_months, enabled, history_status,
  last_completed_date, last_completed_mileage)
  on public.vehicle_maintenance_items to authenticated;

notify pgrst, 'reload schema';
commit;
