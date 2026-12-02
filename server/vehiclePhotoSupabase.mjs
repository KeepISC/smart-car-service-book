import { createClient } from '@supabase/supabase-js'
import { VehiclePhotoError } from './imageValidation.mjs'

export const VEHICLE_PHOTO_BUCKET = 'vehicle-photos'

const clientOptions = {
  auth: { persistSession: false, autoRefreshToken: false },
  global: {
    fetch: (url, options) =>
      fetch(url, { ...options, signal: AbortSignal.timeout(15000) }),
  },
}

function failure(error) {
  // 42501 covers cross-owner, transferred, deleted and unknown vehicles alike.
  if (error.code === '42501')
    return new VehiclePhotoError('PHOTO_FORBIDDEN', 403)
  if (error.code === '53400')
    return new VehiclePhotoError('PHOTO_RATE_LIMITED', 429)
  if (error.code === '22023')
    return new VehiclePhotoError('PHOTO_UPLOAD_INVALID', 409)
  return new VehiclePhotoError('PHOTO_BACKEND_UNAVAILABLE', 503)
}

// Server-only: `serviceKey` bypasses RLS and must stay in private configuration. It is used
// here exclusively for Storage object writes and the cleanup queue.
export function createSupabaseVehiclePhotoStorage({ url, serviceKey }) {
  const bucket = createClient(url, serviceKey, clientOptions).storage.from(
    VEHICLE_PHOTO_BUCKET,
  )
  return {
    async upload(path, body, contentType) {
      const { error } = await bucket.upload(path, body, {
        contentType,
        upsert: false, // Paths are single-use; never overwrite an existing object.
        cacheControl: '3600',
      })
      if (error) throw new VehiclePhotoError('PHOTO_BACKEND_UNAVAILABLE', 503)
    },
    async remove(paths) {
      const { error } = await bucket.remove(paths)
      if (error) throw new VehiclePhotoError('PHOTO_BACKEND_UNAVAILABLE', 503)
    },
  }
}

export function createSupabaseVehiclePhotoRepository({
  url,
  publishableKey,
  serviceKey,
}) {
  const forUser = (token) =>
    createClient(url, publishableKey, {
      ...clientOptions,
      accessToken: async () => token,
    })
  const admin = createClient(url, serviceKey, clientOptions)
  async function call(client, name, args) {
    const { data, error } = await client.rpc(name, args)
    if (error) throw failure(error)
    return data
  }
  return {
    async read(token, vehicleId) {
      const client = forUser(token)
      // Check vehicle visibility separately so missing photos and foreign vehicles differ
      // only for the authorized owner. Storage signing also rechecks its SELECT policy.
      const vehicle = await client
        .from('vehicles')
        .select('id')
        .eq('id', vehicleId)
        .maybeSingle()
      if (vehicle.error) throw failure(vehicle.error)
      if (!vehicle.data) throw new VehiclePhotoError('PHOTO_FORBIDDEN', 403)
      const photo = await client
        .from('vehicle_photos')
        .select('object_path')
        .eq('vehicle_id', vehicleId)
        .maybeSingle()
      if (photo.error) throw failure(photo.error)
      if (!photo.data) return null
      const { data, error } = await client.storage
        .from(VEHICLE_PHOTO_BUCKET)
        .createSignedUrl(photo.data.object_path, 60)
      if (error) throw failure(error)
      return { url: data.signedUrl, expiresIn: 60 }
    },
    reserve: (token, vehicleId) =>
      call(forUser(token), 'reserve_vehicle_photo_upload', {
        p_vehicle_id: vehicleId,
      }),
    commit: (token, vehicleId, path) =>
      call(forUser(token), 'commit_vehicle_photo', {
        p_vehicle_id: vehicleId,
        p_object_path: path,
      }),
    remove: (token, vehicleId) =>
      call(forUser(token), 'remove_vehicle_photo', { p_vehicle_id: vehicleId }),
    claimCleanup: async (limit) =>
      (await call(admin, 'claim_vehicle_photo_cleanup', { p_limit: limit })) ??
      [],
    completeCleanup: (ids) =>
      call(admin, 'complete_vehicle_photo_cleanup', { p_ids: ids }),
  }
}
