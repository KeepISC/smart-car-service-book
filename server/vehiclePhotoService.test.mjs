// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createVehiclePhotoService } from './vehiclePhotoService.mjs'

const vehicleId = '00000000-0000-4000-8000-000000009001'
const path = `${vehicleId}/00000000-0000-4000-8000-000000009002.webp`
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(16),
])
let storage
let repository
let processImage
let service
beforeEach(() => {
  storage = {
    upload: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  }
  repository = {
    reserve: vi.fn().mockResolvedValue(path),
    commit: vi.fn().mockResolvedValue(null),
    remove: vi.fn().mockResolvedValue(null),
    read: vi.fn().mockResolvedValue({
      url: 'https://example.invalid/photo',
      expiresIn: 60,
    }),
    claimCleanup: vi.fn().mockResolvedValue([]),
    completeCleanup: vi.fn().mockResolvedValue(null),
  }
  processImage = vi
    .fn()
    .mockResolvedValue({ body: Buffer.from('webp'), width: 8, height: 4 })
  service = createVehiclePhotoService({ storage, repository, processImage })
})
const request = (overrides = {}) => ({
  token: 'fictional-token',
  vehicleId,
  contentType: 'image/png',
  body: png,
  ...overrides,
})

describe('vehicle photo upload', () => {
  it('authorizes, processes, stores under the database-issued path, then commits', async () => {
    expect(await service.upload(request())).toEqual({ width: 8, height: 4 })
    expect(repository.reserve).toHaveBeenCalledWith(
      'fictional-token',
      vehicleId,
    )
    expect(processImage).toHaveBeenCalledWith(png, 'png')
    expect(storage.upload).toHaveBeenCalledWith(
      path,
      Buffer.from('webp'),
      'image/webp',
    )
    expect(repository.commit).toHaveBeenCalledWith(
      'fictional-token',
      vehicleId,
      path,
    )
    expect(repository.reserve.mock.invocationCallOrder[0]).toBeLessThan(
      processImage.mock.invocationCallOrder[0],
    )
  })

  it('stops before any database or storage work for invalid input', async () => {
    for (const bad of [
      request({ vehicleId: '../other' }),
      request({ contentType: 'image/gif' }),
      request({ body: Buffer.from('<script></script>') }),
      request({ body: Buffer.alloc(10 * 1024 * 1024 + 1) }),
    ])
      await expect(service.upload(bad)).rejects.toBeInstanceOf(Error)
    expect(repository.reserve).not.toHaveBeenCalled()
    expect(storage.upload).not.toHaveBeenCalled()
  })

  it('does not decode or store anything when the caller is not the owner', async () => {
    repository.reserve.mockRejectedValue(
      Object.assign(new Error('x'), { code: 'PHOTO_FORBIDDEN' }),
    )
    await expect(service.upload(request())).rejects.toMatchObject({
      code: 'PHOTO_FORBIDDEN',
    })
    expect(processImage).not.toHaveBeenCalled()
    expect(storage.upload).not.toHaveBeenCalled()
  })

  it('leaves ambiguous commit outcomes to durable cleanup without deleting an active image', async () => {
    repository.commit.mockRejectedValue(new Error('denied'))
    await expect(service.upload(request())).rejects.toThrow('denied')
    expect(storage.remove).not.toHaveBeenCalled()
  })

  it('leaves failed uploads to reservation expiry and preserves the original failure', async () => {
    storage.upload.mockRejectedValue(new Error('upload failed'))
    storage.remove.mockRejectedValue(new Error('remove failed'))
    await expect(service.upload(request())).rejects.toThrow('upload failed')
    expect(repository.commit).not.toHaveBeenCalled()
  })
})

describe('vehicle photo removal and cleanup', () => {
  it('reads only through the caller-scoped repository', async () => {
    expect(await service.read({ token: 'fictional-token', vehicleId })).toEqual(
      { url: 'https://example.invalid/photo', expiresIn: 60 },
    )
    expect(repository.read).toHaveBeenCalledWith('fictional-token', vehicleId)
    await expect(
      service.read({ token: 't', vehicleId: 'bad' }),
    ).rejects.toMatchObject({ code: 'PHOTO_VEHICLE_INVALID' })
  })
  it('delegates removal to the owner-checked database function', async () => {
    await service.remove({ token: 'fictional-token', vehicleId })
    expect(repository.remove).toHaveBeenCalledWith('fictional-token', vehicleId)
    await expect(
      service.remove({ token: 't', vehicleId: 'bad' }),
    ).rejects.toMatchObject({ code: 'PHOTO_VEHICLE_INVALID' })
  })

  it('acknowledges queue rows only after storage deletion succeeds', async () => {
    repository.claimCleanup.mockResolvedValue([{ id: 'a', object_path: path }])
    expect(await service.cleanup()).toEqual({ removed: 1 })
    expect(storage.remove).toHaveBeenCalledWith([path])
    expect(repository.completeCleanup).toHaveBeenCalledWith(['a'])
  })

  it('leaves the lease unacknowledged for retry when storage deletion fails', async () => {
    repository.claimCleanup.mockResolvedValue([{ id: 'a', object_path: path }])
    storage.remove.mockRejectedValue(new Error('storage down'))
    await expect(service.cleanup()).rejects.toThrow('storage down')
    expect(repository.completeCleanup).not.toHaveBeenCalled()
  })

  it('does nothing when the queue is empty', async () => {
    expect(await service.cleanup()).toEqual({ removed: 0 })
    expect(storage.remove).not.toHaveBeenCalled()
  })
})

describe('supabase adapter error mapping', () => {
  it('maps database errors to stable non-leaky codes', async () => {
    vi.resetModules()
    const rpc = vi.fn()
    vi.doMock('@supabase/supabase-js', () => ({
      createClient: () => ({ rpc, storage: { from: () => ({}) } }),
    }))
    const { createSupabaseVehiclePhotoRepository } =
      await import('./vehiclePhotoSupabase.mjs')
    const repo = createSupabaseVehiclePhotoRepository({
      url: 'https://x.supabase.co',
      publishableKey: 'k',
      serviceKey: 's',
    })
    for (const [code, expected] of [
      ['42501', 'PHOTO_FORBIDDEN'],
      ['53400', 'PHOTO_RATE_LIMITED'],
      ['22023', 'PHOTO_UPLOAD_INVALID'],
      ['XX000', 'PHOTO_BACKEND_UNAVAILABLE'],
    ]) {
      rpc.mockResolvedValueOnce({
        data: null,
        error: { code, message: 'SECRET detail' },
      })
      const error = await repo.reserve('t', vehicleId).catch((e) => e)
      expect(error.code).toBe(expected)
      expect(error.message).not.toContain('SECRET')
    }
    vi.doUnmock('@supabase/supabase-js')
  })
})
