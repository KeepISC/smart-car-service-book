// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import sharp from 'sharp'
import { vehiclePhotoHandler } from './vehiclePhotoHttp.mjs'
import { createVehiclePhotoService } from './vehiclePhotoService.mjs'
import { createSharpImageProcessor } from './imageProcessor.mjs'
import { MAX_UPLOAD_BYTES, VehiclePhotoError } from './imageValidation.mjs'
import { ProvisioningError } from './provisioning.mjs'

const vehicleId = '00000000-0000-4000-8000-000000008111'
const origin = 'https://example.invalid'
const headers = { Origin: origin, Authorization: 'Bearer fictional-token' }
let authenticate
let photos
let server
let url
beforeEach(() => {
  authenticate = vi
    .fn()
    .mockResolvedValue({ ownerId: 'fictional-stable-owner' })
  photos = {
    upload: vi.fn().mockResolvedValue({ width: 1, height: 1 }),
    read: vi.fn().mockResolvedValue(null),
    remove: vi.fn().mockResolvedValue(undefined),
  }
})
afterEach(async () => {
  if (server) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    server = undefined
  }
})
async function start(options = {}) {
  server = createServer(
    vehiclePhotoHandler({
      allowedOrigins: [origin],
      authenticate,
      photos,
      ...options,
    }),
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  url = `http://127.0.0.1:${server.address().port}/vehicles/${vehicleId}/photo`
}
const put = (body = Buffer.from('fictional'), extraHeaders = {}) =>
  fetch(url, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'image/png', ...extraHeaders },
    body,
  })
function streamUpload(chunks, end = true, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      url,
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'image/png', ...extraHeaders },
      },
      (response) => {
        response.resume()
        response.on('end', () => resolve(response.statusCode))
      },
    )
    request.on('error', reject)
    for (const chunk of chunks) request.write(chunk)
    if (end) request.end()
    // Do not leave a deliberately unfinished request alive after its response.
    request.on('response', () => request.end())
  })
}

it('serves read/delete/upload with the verified token and a route-selected vehicle only', async () => {
  await start()
  expect((await put()).status).toBe(200)
  expect(photos.upload).toHaveBeenCalledWith({
    token: 'fictional-token',
    vehicleId,
    contentType: 'image/png',
    body: Buffer.from('fictional'),
  })
  photos.read.mockResolvedValue({
    url: 'https://example.invalid/signed',
    expiresIn: 60,
  })
  const read = await fetch(url, { headers })
  expect(await read.json()).toEqual({
    photo: { url: 'https://example.invalid/signed', expiresIn: 60 },
  })
  expect(read.headers.get('cache-control')).toBe('no-store')
  expect((await fetch(url, { method: 'DELETE', headers })).status).toBe(204)
  expect(photos.remove).toHaveBeenCalledWith({
    token: 'fictional-token',
    vehicleId,
  })
})
it('restricts CORS, methods, paths, bearer authentication and preflight', async () => {
  await start()
  expect(
    (
      await fetch(url, {
        headers: { ...headers, Origin: 'https://foreign.invalid' },
      })
    ).status,
  ).toBe(403)
  expect((await fetch(url, { headers: { Origin: origin } })).status).toBe(401)
  expect((await fetch(url + '?owner=chosen', { headers })).status).toBe(404)
  expect((await fetch(url, { method: 'POST', headers })).status).toBe(405)
  const preflight = await fetch(url, {
    method: 'OPTIONS',
    headers: { Origin: origin },
  })
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get('access-control-allow-headers')).toBe(
    'Authorization, Content-Type',
  )
  expect(authenticate).not.toHaveBeenCalled()
})
it('rejects declared and streamed oversize bodies before service work', async () => {
  await start()
  expect(
    await streamUpload([], true, {
      'Content-Length': String(MAX_UPLOAD_BYTES + 1),
    }),
  ).toBe(413)
  expect(authenticate).not.toHaveBeenCalled()
  expect(
    await streamUpload([Buffer.alloc(MAX_UPLOAD_BYTES), Buffer.alloc(1)]),
  ).toBe(413)
  expect(photos.upload).not.toHaveBeenCalled()
})
it('times out stalled streams and rejects encoded, unsupported and body-bearing delete requests', async () => {
  await start({ bodyTimeoutMs: 30 })
  expect(await streamUpload([Buffer.from('x')], false)).toBe(408)
  expect((await put(undefined, { 'Content-Encoding': 'gzip' })).status).toBe(
    415,
  )
  expect(
    (await put(undefined, { 'Content-Type': 'image/svg+xml' })).status,
  ).toBe(415)
  expect(
    (await fetch(url, { method: 'DELETE', headers, body: 'owner=chosen' }))
      .status,
  ).toBe(400)
  expect(photos.upload).not.toHaveBeenCalled()
})
it.each([
  new ProvisioningError(401, 'private Firebase diagnostic'),
  new VehiclePhotoError('PHOTO_FORBIDDEN', 403),
  new Error('private credential'),
])('sanitizes rejected identity/ownership/backend responses', async (error) => {
  await start()
  authenticate.mockRejectedValue(error)
  const result = await put()
  expect(result.status).toBe(error.status ?? 503)
  expect(await result.text()).not.toContain(error.message)
  expect(photos.upload).not.toHaveBeenCalled()
})
it('bounds forged-token attempts and resets its window', async () => {
  let timestamp = 0
  await start({ maxRequests: 1, now: () => timestamp })
  authenticate.mockRejectedValue(new ProvisioningError(401, 'invalid'))
  expect((await put()).status).toBe(401)
  expect((await put()).status).toBe(429)
  expect(authenticate).toHaveBeenCalledOnce()
  timestamp = 60000
  expect((await put()).status).toBe(401)
})
it('limits uploads by stable owner across different tokens', async () => {
  await start({ maxOwnerUploads: 1 })
  expect((await put()).status).toBe(200)
  expect(
    (await put(undefined, { Authorization: 'Bearer refreshed-token' })).status,
  ).toBe(429)
  expect((await fetch(url, { headers })).status).toBe(200)
  expect(photos.upload).toHaveBeenCalledOnce()
})
it('bounds concurrent work and frees capacity after a failure', async () => {
  let release
  const entered = new Promise((resolve) => {
    authenticate.mockImplementationOnce(() => {
      resolve()
      return new Promise((done) => {
        release = done
      })
    })
  })
  await start({ maxConcurrent: 1 })
  const pending = put()
  await entered
  expect((await put()).status).toBe(429)
  release({ ownerId: 'fictional-stable-owner' })
  expect((await pending).status).toBe(200)
  expect((await put()).status).toBe(200)
})
it('runs HTTP uploads through real signature validation and Sharp normalization', async () => {
  const path = `${vehicleId}/00000000-0000-4000-8000-000000008112.webp`
  const storage = { upload: vi.fn(), remove: vi.fn() }
  const repository = {
    reserve: vi.fn().mockResolvedValue(path),
    commit: vi.fn(),
  }
  photos = createVehiclePhotoService({
    storage,
    repository,
    processImage: createSharpImageProcessor(sharp),
  })
  await start()
  const png = await sharp({
    create: { width: 2000, height: 1000, channels: 3, background: '#123456' },
  })
    .png()
    .toBuffer()
  const uploaded = await put(png)
  expect(await uploaded.json()).toEqual({ width: 1600, height: 800 })
  const [storedPath, bytes, mime] = storage.upload.mock.calls[0]
  expect(storedPath).toBe(path)
  expect(mime).toBe('image/webp')
  expect((await sharp(bytes).metadata()).format).toBe('webp')
  expect((await put(png, { 'Content-Type': 'image/jpeg' })).status).toBe(415)
  expect((await put(Buffer.from('<script>private</script>'))).status).toBe(415)
  expect(storage.upload).toHaveBeenCalledOnce()
})
