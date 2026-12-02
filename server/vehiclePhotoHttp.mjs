import { MAX_UPLOAD_BYTES, VehiclePhotoError } from './imageValidation.mjs'
import { ProvisioningError } from './provisioning.mjs'

function readBody(request, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    const finish = (error) => {
      clearTimeout(timer)
      request.removeListener('data', data)
      request.removeListener('end', end)
      request.removeListener('aborted', aborted)
      request.removeListener('error', aborted)
      if (error) {
        request.pause()
        reject(error)
      } else resolve(Buffer.concat(chunks, size))
    }
    const data = (chunk) => {
      size += chunk.length
      if (size > MAX_UPLOAD_BYTES)
        finish(new VehiclePhotoError('PHOTO_TOO_LARGE', 413))
      else chunks.push(chunk)
    }
    const end = () => finish()
    const aborted = () =>
      finish(new VehiclePhotoError('PHOTO_BODY_INVALID', 400))
    const timer = setTimeout(
      () => finish(new VehiclePhotoError('PHOTO_BODY_TIMEOUT', 408)),
      timeoutMs,
    )
    request.on('data', data)
    request.once('end', end)
    request.once('aborted', aborted)
    request.once('error', aborted)
  })
}

export function vehiclePhotoHandler({
  allowedOrigins,
  authenticate,
  photos,
  maxRequests = 120,
  maxConcurrent = 2,
  maxOwnerRequests = 30,
  maxOwnerUploads = 5,
  bodyTimeoutMs = 15000,
  now = Date.now,
}) {
  let windowStarted = now()
  let requests = 0
  let active = 0
  const owners = new Map()
  return async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    // Closing rejected requests stops oversized/unauthenticated streams without draining.
    response.setHeader('Connection', 'close')
    const origin = request.headers.origin
    if (!allowedOrigins.includes(origin)) return response.writeHead(403).end()
    response.setHeader('Access-Control-Allow-Origin', origin)
    response.setHeader('Vary', 'Origin')
    const route =
      /^\/vehicles\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/photo$/.exec(
        request.url,
      )
    if (!route) return response.writeHead(404).end()
    if (request.method === 'OPTIONS') {
      response.setHeader('Access-Control-Allow-Methods', 'GET, PUT, DELETE')
      response.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type',
      )
      return response.writeHead(204).end()
    }
    if (!['GET', 'PUT', 'DELETE'].includes(request.method))
      return response.writeHead(405, { Allow: 'GET, PUT, DELETE' }).end()
    const token = /^Bearer ([^\s]{1,16384})$/.exec(
      request.headers.authorization ?? '',
    )?.[1]
    if (!token) return response.writeHead(401).end()
    const timestamp = now()
    if (timestamp - windowStarted >= 60000) {
      windowStarted = timestamp
      requests = 0
      owners.clear()
    }
    const limited = () => response.writeHead(429, { 'Retry-After': '60' }).end()
    // Bound even forged-token verification and image decoder concurrency per process.
    if (requests >= maxRequests || active >= maxConcurrent) return limited()
    requests += 1
    active += 1
    try {
      const length = request.headers['content-length']
      if (length !== undefined && !/^\d+$/.test(length))
        throw new VehiclePhotoError('PHOTO_BODY_INVALID', 400)
      const upload = request.method === 'PUT'
      if (upload) {
        if (Number(length ?? 0) > MAX_UPLOAD_BYTES)
          throw new VehiclePhotoError('PHOTO_TOO_LARGE', 413)
        if (request.headers['content-encoding'])
          throw new VehiclePhotoError('PHOTO_TYPE_UNSUPPORTED', 415)
        const mime = String(request.headers['content-type'] ?? '')
          .split(';')[0]
          .trim()
          .toLowerCase()
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime))
          throw new VehiclePhotoError('PHOTO_TYPE_UNSUPPORTED', 415)
      } else if (
        request.headers['transfer-encoding'] ||
        Number(length ?? 0) !== 0
      )
        throw new VehiclePhotoError('PHOTO_BODY_INVALID', 400)

      const { ownerId } = await authenticate(token)
      const owner = owners.get(ownerId) ?? { requests: 0, uploads: 0 }
      if (
        owner.requests >= maxOwnerRequests ||
        (upload && owner.uploads >= maxOwnerUploads)
      )
        return limited()
      owner.requests += 1
      if (upload) owner.uploads += 1
      owners.set(ownerId, owner)
      const input = { token, vehicleId: route[1] }
      if (upload) {
        input.contentType = request.headers['content-type']
        input.body = await readBody(request, bodyTimeoutMs)
        const result = await photos.upload(input)
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(result))
      } else if (request.method === 'GET') {
        const result = await photos.read(input)
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ photo: result }))
      } else {
        await photos.remove(input)
        response.writeHead(204).end()
      }
    } catch (error) {
      const status =
        error instanceof VehiclePhotoError || error instanceof ProvisioningError
          ? error.status
          : 503
      // Never include decoder, SDK, identity, or SQL diagnostics.
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          error: 'Vehicle photo request could not be completed.',
        }),
      )
    } finally {
      active -= 1
    }
  }
}
