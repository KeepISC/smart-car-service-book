// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { startVehiclePhotoCleanup } from './vehiclePhotoCleanup.mjs'
afterEach(() => vi.useRealTimers())
it('runs at startup, prevents overlaps, retries failures and stops on shutdown', async () => {
  vi.useFakeTimers()
  let release
  const photos = {
    cleanup: vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            release = done
          }),
      )
      .mockRejectedValueOnce(new Error('private'))
      .mockResolvedValue({ removed: 0 }),
  }
  const onError = vi.fn()
  const stop = startVehiclePhotoCleanup({ photos, intervalMs: 1000, onError })
  expect(photos.cleanup).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(2000)
  expect(photos.cleanup).toHaveBeenCalledOnce()
  release({ removed: 1 })
  await vi.advanceTimersByTimeAsync(1000)
  expect(onError).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1000)
  expect(photos.cleanup).toHaveBeenCalledTimes(3)
  await stop()
  await vi.advanceTimersByTimeAsync(5000)
  expect(photos.cleanup).toHaveBeenCalledTimes(3)
})
