// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import {
  createSupabaseVehiclePhotoRepository,
  createSupabaseVehiclePhotoStorage,
} from './vehiclePhotoSupabase.mjs'

const vehicleId = '00000000-0000-4000-8000-000000008121'
const path = `${vehicleId}/00000000-0000-4000-8000-000000008122.webp`
const config = {
  url: 'https://example.supabase.co',
  publishableKey: 'fictional-public-key',
  serviceKey: 'fictional-service-key',
}
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
afterEach(() => vi.restoreAllMocks())
it('looks up references and signs reads with the caller token, never the service key', async () => {
  const transport = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(json({ id: vehicleId }))
    .mockResolvedValueOnce(json({ object_path: path }))
    .mockResolvedValueOnce(
      json({
        signedURL: '/object/sign/vehicle-photos/fictional?token=fictional',
      }),
    )
  const repo = createSupabaseVehiclePhotoRepository(config)
  expect(await repo.read('fictional-user-token', vehicleId)).toEqual({
    url: expect.stringContaining('/object/sign/vehicle-photos/'),
    expiresIn: 60,
  })
  for (const [, options] of transport.mock.calls) {
    expect(new Headers(options.headers).get('authorization')).toBe(
      'Bearer fictional-user-token',
    )
    expect(new Headers(options.headers).get('apikey')).toBe(
      config.publishableKey,
    )
  }
  expect(JSON.parse(transport.mock.calls[2][1].body)).toEqual({ expiresIn: 60 })
})
it('returns no photo for an owned vehicle without a reference and refuses a hidden vehicle', async () => {
  const transport = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(json({ id: vehicleId }))
    .mockResolvedValueOnce(json(null))
    .mockResolvedValueOnce(json(null))
  const repo = createSupabaseVehiclePhotoRepository(config)
  expect(await repo.read('t', vehicleId)).toBeNull()
  await expect(repo.read('t', vehicleId)).rejects.toMatchObject({ status: 403 })
  expect(transport).toHaveBeenCalledTimes(3)
})
it('does not return a URL when Storage rechecks deny access after a transfer', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(json({ id: vehicleId }))
    .mockResolvedValueOnce(json({ object_path: path }))
    .mockResolvedValueOnce(
      json({ message: 'private Storage diagnostic', statusCode: '403' }, 403),
    )
  await expect(
    createSupabaseVehiclePhotoRepository(config).read('t', vehicleId),
  ).rejects.toMatchObject({ code: 'PHOTO_BACKEND_UNAVAILABLE' })
})
it('writes immutable WebP objects and removes cleanup batches using service credentials', async () => {
  const transport = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(json({ Key: path }))
    .mockResolvedValueOnce(json([]))
  const storage = createSupabaseVehiclePhotoStorage(config)
  await storage.upload(path, Buffer.from('fictional'), 'image/webp')
  await storage.remove([path])
  const upload = transport.mock.calls[0][1]
  expect(new Headers(upload.headers).get('authorization')).toBe(
    `Bearer ${config.serviceKey}`,
  )
  expect(new Headers(upload.headers).get('x-upsert')).toBe('false')
  expect(new Headers(upload.headers).get('content-type')).toBe('image/webp')
  expect(JSON.parse(transport.mock.calls[1][1].body)).toEqual({
    prefixes: [path],
  })
})
