// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PHOTO_MAX_ORIGINAL_BYTES,
  PHOTO_TARGET_MAX_BYTES,
  fitWithin,
  prepareVehiclePhoto,
  type DecodedImage,
  type PhotoImageDeps,
} from './vehiclePhotoImage'
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]
const jpeg = [0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]
const webp = [...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBP')]
const file = (bytes: number[], type: string, padding = 0) =>
  new File([new Uint8Array(bytes), new Uint8Array(padding)], 'photo', { type })
const webpBlob = (size: number) =>
  new Blob([new Uint8Array(size)], { type: 'image/webp' })

function deps(
  width: number,
  height: number,
  sizes: Array<Blob | null>,
): { deps: PhotoImageDeps; close: ReturnType<typeof vi.fn> } {
  const close = vi.fn()
  const image: DecodedImage = { width, height, draw: vi.fn(), close }
  const encode = vi.fn()
  sizes.forEach((blob) => encode.mockResolvedValueOnce(blob))
  return { deps: { decode: async () => image, encode }, close }
}

describe('fitWithin', () => {
  it.each([
    [4000, 3000, 1600, 1200],
    [3000, 4000, 1200, 1600],
    [1600, 1600, 1600, 1600],
    [800, 600, 800, 600],
    [10000, 1, 1600, 1],
  ])('%i×%i fits to %i×%i without upscaling', (w, h, ew, eh) => {
    expect(fitWithin(w, h, 1600)).toEqual({ width: ew, height: eh })
  })
})

describe('prepareVehiclePhoto', () => {
  it('rejects originals above 10 MB before decoding', async () => {
    const decode = vi.fn()
    await expect(
      prepareVehiclePhoto(file(png, 'image/png', PHOTO_MAX_ORIGINAL_BYTES), {
        decode,
        encode: vi.fn(),
      }),
    ).rejects.toMatchObject({ problem: 'too-large' })
    expect(decode).not.toHaveBeenCalled()
  })

  it('accepts exactly 10 MB', async () => {
    const { deps: d } = deps(10, 10, [webpBlob(1000)])
    const exact = new File(
      [
        new Uint8Array(png),
        new Uint8Array(PHOTO_MAX_ORIGINAL_BYTES - png.length),
      ],
      'p',
      { type: 'image/png' },
    )
    await expect(prepareVehiclePhoto(exact, d)).resolves.toBeTruthy()
  })

  it.each([
    ['image/gif', png],
    ['image/svg+xml', png],
    ['', png],
  ])('rejects unsupported declared type %s', async (type, bytes) => {
    await expect(
      prepareVehiclePhoto(file(bytes, type), {
        decode: vi.fn(),
        encode: vi.fn(),
      }),
    ).rejects.toMatchObject({ problem: 'unsupported-type' })
  })

  it('rejects files whose content does not match their type', async () => {
    const text = [...Buffer.from('<script>alert(1)</script>')]
    for (const [bytes, type] of [
      [text, 'image/png'],
      [jpeg, 'image/png'],
      [png, 'image/webp'],
    ] as const)
      await expect(
        prepareVehiclePhoto(file([...bytes], type), {
          decode: vi.fn(),
          encode: vi.fn(),
        }),
      ).rejects.toMatchObject({ problem: 'invalid-image' })
  })

  it('accepts JPEG, PNG and WebP and resizes within 1600 px', async () => {
    for (const [bytes, type] of [
      [jpeg, 'image/jpeg'],
      [png, 'image/png'],
      [webp, 'image/webp'],
    ] as const) {
      const { deps: d, close } = deps(4000, 2000, [webpBlob(300 * 1024)])
      const result = await prepareVehiclePhoto(file([...bytes], type), d)
      expect([result.width, result.height]).toEqual([1600, 800])
      expect(result.blob.type).toBe('image/webp')
      expect(d.encode).toHaveBeenCalledWith(expect.anything(), 1600, 800, 0.85)
      expect(close).toHaveBeenCalled()
    }
  })

  it('lowers quality only until the result fits the target', async () => {
    const { deps: d } = deps(2000, 2000, [
      webpBlob(PHOTO_TARGET_MAX_BYTES + 1),
      webpBlob(PHOTO_TARGET_MAX_BYTES - 1),
      webpBlob(10),
    ])
    const result = await prepareVehiclePhoto(file(png, 'image/png'), d)
    expect(result.blob.size).toBe(PHOTO_TARGET_MAX_BYTES - 1)
    expect(d.encode).toHaveBeenCalledTimes(2)
  })

  it('keeps the smallest quality attempt when the target is unreachable', async () => {
    const big = PHOTO_TARGET_MAX_BYTES * 2
    const { deps: d } = deps(2000, 2000, Array(5).fill(webpBlob(big)))
    const result = await prepareVehiclePhoto(file(png, 'image/png'), d)
    expect(d.encode).toHaveBeenCalledTimes(5)
    expect(result.blob.size).toBe(big)
  })

  it('keeps the smallest result even when later quality attempts produce larger files', async () => {
    const { deps: d } = deps(
      2000,
      2000,
      [800, 700, 600, 500, 550].map((kb) => webpBlob(kb * 1024)),
    )
    expect(
      (await prepareVehiclePhoto(file(png, 'image/png'), d)).blob.size,
    ).toBe(500 * 1024)
  })
  it.each([
    [0, 10],
    [NaN, 10],
    [Infinity, 10],
    [7000, 6000],
  ])(
    'rejects invalid or excessive decoded dimensions %j',
    async (width, height) => {
      const { deps: d, close } = deps(width, height, [webpBlob(1000)])
      await expect(
        prepareVehiclePhoto(file(png, 'image/png'), d),
      ).rejects.toMatchObject({ problem: 'invalid-image' })
      expect(d.encode).not.toHaveBeenCalled()
      expect(close).toHaveBeenCalledOnce()
    },
  )
  it('cleans up decoder resources on encoder failure', async () => {
    const { deps: d, close } = deps(100, 100, [])
    vi.mocked(d.encode).mockRejectedValue(
      new Error('private encoder diagnostic'),
    )
    await expect(
      prepareVehiclePhoto(file(png, 'image/png'), d),
    ).rejects.toMatchObject({ problem: 'encode-unsupported' })
    expect(close).toHaveBeenCalledOnce()
  })

  it('refuses to upload when the browser cannot encode WebP', async () => {
    const { deps: d, close } = deps(10, 10, [
      new Blob(['x'], { type: 'image/png' }),
    ])
    await expect(
      prepareVehiclePhoto(file(png, 'image/png'), d),
    ).rejects.toMatchObject({
      problem: 'encode-unsupported',
    })
    expect(close).toHaveBeenCalled()
  })

  it('reports undecodable images', async () => {
    const failing: PhotoImageDeps = {
      decode: async () => {
        const { PhotoPreparationError } = await import('./vehiclePhotoImage')
        throw new PhotoPreparationError('invalid-image')
      },
      encode: vi.fn(),
    }
    await expect(
      prepareVehiclePhoto(file(png, 'image/png'), failing),
    ).rejects.toMatchObject({
      problem: 'invalid-image',
    })
  })
})

describe('browser image adapters', () => {
  it('honors orientation, draws resized pixels, encodes WebP and closes the bitmap', async () => {
    const bitmap = { width: 3200, height: 2400, close: vi.fn() }
    const decode = vi.fn().mockResolvedValue(bitmap)
    vi.stubGlobal('createImageBitmap', decode)
    const context = { drawImage: vi.fn(), imageSmoothingQuality: '' }
    const convert = vi.fn().mockResolvedValue(webpBlob(1000))
    const sizes: number[][] = []
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(width: number, height: number) {
          sizes.push([width, height])
        }
        getContext() {
          return context
        }
        convertToBlob = convert
      },
    )
    // The production adapter checks the prototype for browser support.
    Object.defineProperty(OffscreenCanvas.prototype, 'convertToBlob', {
      value: convert,
    })
    const original = file(jpeg, 'image/jpeg')
    const result = await prepareVehiclePhoto(original)
    expect(decode).toHaveBeenCalledWith(original, {
      imageOrientation: 'from-image',
    })
    expect(sizes).toEqual([[1600, 1200]])
    expect(context.drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 1600, 1200)
    expect(convert).toHaveBeenCalledWith({ type: 'image/webp', quality: 0.85 })
    expect(result.blob.type).toBe('image/webp')
    expect(bitmap.close).toHaveBeenCalledOnce()
  })
  it('falls back to an HTML image/canvas and releases the temporary URL', async () => {
    vi.stubGlobal('createImageBitmap', undefined)
    vi.stubGlobal('OffscreenCanvas', undefined)
    const createUrl = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:decode')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.stubGlobal(
      'Image',
      class {
        naturalWidth = 800
        naturalHeight = 600
        onload?: () => void
        set src(_value: string) {
          queueMicrotask(() => this.onload?.())
        }
      },
    )
    const drawImage = vi.fn()
    const encode = vi.fn((done: (blob: Blob) => void) => done(webpBlob(1000)))
    vi.stubGlobal('document', {
      createElement: () => ({
        getContext: () => ({ drawImage }),
        toBlob: encode,
      }),
    })
    const result = await prepareVehiclePhoto(file(png, 'image/png'))
    expect([result.width, result.height]).toEqual([800, 600])
    expect(encode).toHaveBeenCalledWith(
      expect.any(Function),
      'image/webp',
      0.85,
    )
    expect(createUrl).toHaveBeenCalledOnce()
    expect(revoke).toHaveBeenCalledWith('blob:decode')
  })
})
