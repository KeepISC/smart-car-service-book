import { firebaseDatabaseToken } from './firebaseToken'

export type VehiclePhotoFailure =
  | 'not-configured'
  | 'unauthorized'
  | 'forbidden'
  | 'too-large'
  | 'unsupported'
  | 'rate-limited'
  | 'network'
  | 'unavailable'

export class VehiclePhotoRequestError extends Error {
  readonly failure: VehiclePhotoFailure
  constructor(failure: VehiclePhotoFailure) {
    super(failure)
    this.name = 'VehiclePhotoRequestError'
    this.failure = failure
  }
}

export const vehiclePhotoFailureMessages: Record<VehiclePhotoFailure, string> =
  {
    'not-configured': 'Vehicle photos are not available right now.',
    unauthorized: 'Your session has expired. Sign in again to manage photos.',
    forbidden: 'You no longer have access to this vehicle.',
    'too-large': 'This photo is too large to upload.',
    unsupported: 'The server could not accept this photo. Choose another one.',
    'rate-limited': 'Too many photo requests. Wait a minute and try again.',
    network: 'The photo service could not be reached. Check your connection.',
    unavailable: 'The photo service failed. Please try again.',
  }

export interface VehiclePhoto {
  url: string
  expiresIn: number
}

// Failures that mean the caller is not (or no longer) allowed to use this vehicle.
export function isAccessLost(error: unknown) {
  return (
    error instanceof VehiclePhotoRequestError &&
    (error.failure === 'forbidden' || error.failure === 'unauthorized')
  )
}

function photoUrl(vehicleId: string): URL {
  let base: URL
  try {
    base = new URL(import.meta.env.VITE_VEHICLE_PHOTOS_URL)
  } catch {
    throw new VehiclePhotoRequestError('not-configured')
  }
  const secure =
    base.protocol === 'https:' ||
    (base.protocol === 'http:' &&
      ['localhost', '127.0.0.1'].includes(base.hostname))
  if (
    !secure ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== '/' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      vehicleId,
    )
  )
    throw new VehiclePhotoRequestError('not-configured')
  return new URL(`/vehicles/${vehicleId.toLowerCase()}/photo`, base)
}

function failureForStatus(status: number): VehiclePhotoFailure {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not-configured'
  if (status === 413) return 'too-large'
  if (status === 415 || status === 400 || status === 409) return 'unsupported'
  if (status === 429) return 'rate-limited'
  return 'unavailable'
}

// The Firebase ID token is the only credential; the server derives ownership from it.
async function token(): Promise<string> {
  try {
    const value = await firebaseDatabaseToken()
    if (value) return value
  } catch {
    // Unverified account: treated like an expired session.
  }
  throw new VehiclePhotoRequestError('unauthorized')
}

async function send(
  vehicleId: string,
  method: 'GET' | 'DELETE',
  signal?: AbortSignal,
): Promise<Response> {
  const url = photoUrl(vehicleId)
  if (signal?.aborted) throw new VehiclePhotoRequestError('network')
  const bearer = await token()
  if (signal?.aborted) throw new VehiclePhotoRequestError('network')
  let response: Response
  try {
    response = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${bearer}` },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(20000)])
        : AbortSignal.timeout(20000),
    })
  } catch {
    throw new VehiclePhotoRequestError('network')
  }
  if (!response.ok)
    throw new VehiclePhotoRequestError(failureForStatus(response.status))
  return response
}

// Returns a short-lived signed URL, or null when the vehicle has no photo.
export async function getVehiclePhoto(
  vehicleId: string,
  signal?: AbortSignal,
): Promise<VehiclePhoto | null> {
  const response = await send(vehicleId, 'GET', signal)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new VehiclePhotoRequestError('unavailable')
  }
  const photo =
    typeof body === 'object' && body !== null && 'photo' in body
      ? body.photo
      : undefined
  if (photo === null) return null
  if (
    typeof photo === 'object' &&
    photo !== null &&
    'url' in photo &&
    typeof photo.url === 'string' &&
    'expiresIn' in photo &&
    typeof photo.expiresIn === 'number' &&
    Number.isFinite(photo.expiresIn) &&
    photo.expiresIn > 0 &&
    photo.expiresIn <= 300
  ) {
    try {
      const url = new URL(photo.url)
      if (url.protocol === 'https:' && !url.username && !url.password)
        return { url: url.toString(), expiresIn: photo.expiresIn }
    } catch {
      /* Treat malformed responses as unavailable. */
    }
  }
  // A proxy or static page answering 200 must not look like "no photo".
  throw new VehiclePhotoRequestError('unavailable')
}

export async function removeVehiclePhoto(
  vehicleId: string,
  signal?: AbortSignal,
): Promise<void> {
  const response = await send(vehicleId, 'DELETE', signal)
  if (response.status !== 204) throw new VehiclePhotoRequestError('unavailable')
}

// XMLHttpRequest is used only because fetch cannot report upload progress.
export async function uploadVehiclePhoto(
  vehicleId: string,
  photo: Blob,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const url = photoUrl(vehicleId)
  if (signal?.aborted) throw new VehiclePhotoRequestError('network')
  const bearer = await token()
  if (signal?.aborted) throw new VehiclePhotoRequestError('network')
  await new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open('PUT', url.toString())
    request.setRequestHeader('Authorization', `Bearer ${bearer}`)
    request.setRequestHeader('Content-Type', 'image/webp')
    request.timeout = 60000
    request.withCredentials = false
    const abort = () => request.abort()
    const finish = (failure?: VehiclePhotoFailure) => {
      signal?.removeEventListener('abort', abort)
      if (failure) reject(new VehiclePhotoRequestError(failure))
      else resolve()
    }
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0)
        onProgress(Math.min(1, Math.max(0, event.loaded / event.total)))
    }
    request.onload = () => {
      if (request.status !== 200)
        return finish(failureForStatus(request.status))
      try {
        const result = JSON.parse(request.responseText)
        if (
          ![result?.width, result?.height].every(
            (value) => Number.isInteger(value) && value > 0 && value <= 1600,
          )
        )
          return finish('unavailable')
        finish()
      } catch {
        finish('unavailable')
      }
    }
    request.onerror = request.ontimeout = () => finish('network')
    request.onabort = () => finish('network')
    signal?.addEventListener('abort', abort, { once: true })
    try {
      request.send(photo)
    } catch {
      finish('network')
    }
  })
}
