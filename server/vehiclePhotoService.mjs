import { VehiclePhotoError, validateImageUpload } from './imageValidation.mjs'

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function requireVehicleId(vehicleId) {
  if (!uuidPattern.test(String(vehicleId)))
    throw new VehiclePhotoError('PHOTO_VEHICLE_INVALID', 400)
}

// Orchestrates vehicle photo changes behind two replaceable ports:
//   storage:    { upload(path, body, contentType), remove(paths) }       (service role)
//   repository: { reserve, commit, remove, claimCleanup, completeCleanup }
// `reserve`, `commit` and `remove` run with the CALLER's token, so the database - not this
// code - decides ownership. Storage paths are issued by the database, never by the client.
export function createVehiclePhotoService({
  storage,
  repository,
  processImage,
}) {
  return {
    async upload({ token, vehicleId, contentType, body }) {
      requireVehicleId(vehicleId)
      const format = validateImageUpload({ contentType, body })
      // Authorize before spending CPU on decoding or writing any object.
      const path = await repository.reserve(token, vehicleId)
      const processed = await processImage(body, format)
      await storage.upload(path, processed.body, 'image/webp')
      // A lost commit response can mean the transaction succeeded. Never delete here:
      // the durable queue sweeps failed uploads without risking an active reference.
      await repository.commit(token, vehicleId, path)
      return { width: processed.width, height: processed.height }
    },

    async read({ token, vehicleId }) {
      requireVehicleId(vehicleId)
      return repository.read(token, vehicleId)
    },

    async remove({ token, vehicleId }) {
      requireVehicleId(vehicleId)
      await repository.remove(token, vehicleId)
    },

    // Deletes objects the database has released (replaced, removed, vehicle deleted,
    // transferred, or expired reservations). Rows are acknowledged only after deletion
    // succeeded; unacknowledged leases are retried by the database.
    async cleanup(limit = 50) {
      const claimed = await repository.claimCleanup(limit)
      if (claimed.length === 0) return { removed: 0 }
      await storage.remove(claimed.map((item) => item.object_path))
      await repository.completeCleanup(claimed.map((item) => item.id))
      return { removed: claimed.length }
    },
  }
}
