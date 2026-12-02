// Public build configuration; this is a UI rollout gate, not authorization.
export function isServiceHistoryEnabled(): boolean {
  return import.meta.env.VITE_SERVICE_HISTORY_ENABLED === 'true'
}
// Public build flag mirroring the server's VEHICLE_PHOTOS_ENABLED rollout gate; not authorization.
export function isVehiclePhotosEnabled(): boolean {
  return import.meta.env.VITE_VEHICLE_PHOTOS_ENABLED === 'true'
}
