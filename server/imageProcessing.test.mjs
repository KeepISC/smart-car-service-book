// @vitest-environment node
import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { createSharpImageProcessor } from './imageProcessor.mjs'
import {
  MAX_UPLOAD_BYTES,
  detectImageType,
  validateImageUpload,
} from './imageValidation.mjs'

const raw = { width: 8, height: 4, channels: 3, background: '#336699' }
const make = (format, extra = {}) =>
  sharp({ create: raw })[format](extra).toBuffer()
const codeOf = (action) => {
  try {
    action()
  } catch (error) {
    return error.code
  }
  return null
}

describe('image validation', () => {
  it('detects real formats from signatures', async () => {
    expect(detectImageType(await make('jpeg'))).toBe('jpeg')
    expect(detectImageType(await make('png'))).toBe('png')
    expect(detectImageType(await make('webp'))).toBe('webp')
    expect(detectImageType(Buffer.from('<svg></svg>'))).toBeNull()
  })

  it('accepts matching JPEG, PNG and WebP uploads', async () => {
    for (const [format, contentType] of [
      ['jpeg', 'image/jpeg'],
      ['png', 'image/png'],
      ['webp', 'image/webp; charset=binary'],
    ])
      expect(
        validateImageUpload({ contentType, body: await make(format) }),
      ).toBe(format)
  })

  it('rejects oversized, empty, unsupported and spoofed uploads', async () => {
    const png = await make('png')
    const big = Buffer.concat([png, Buffer.alloc(MAX_UPLOAD_BYTES)])
    expect(
      codeOf(() =>
        validateImageUpload({ contentType: 'image/png', body: big }),
      ),
    ).toBe('PHOTO_TOO_LARGE')
    expect(
      codeOf(() =>
        validateImageUpload({
          contentType: 'image/png',
          body: Buffer.alloc(0),
        }),
      ),
    ).toBe('PHOTO_EMPTY')
    expect(
      codeOf(() =>
        validateImageUpload({ contentType: 'image/gif', body: png }),
      ),
    ).toBe('PHOTO_TYPE_UNSUPPORTED')
    expect(
      codeOf(() =>
        validateImageUpload({
          contentType: 'image/svg+xml',
          body: Buffer.from('<svg/>'),
        }),
      ),
    ).toBe('PHOTO_TYPE_UNSUPPORTED')
    // Declared PNG that is really a script, or a JPEG declared as PNG.
    expect(
      codeOf(() =>
        validateImageUpload({
          contentType: 'image/png',
          body: Buffer.from('<script>alert(1)</script>'),
        }),
      ),
    ).toBe('PHOTO_CONTENT_INVALID')
    expect(
      codeOf(() =>
        validateImageUpload({
          contentType: 'image/png',
          body: Buffer.from(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1])),
        }),
      ),
    ).toBe('PHOTO_CONTENT_INVALID')
  })

  it('accepts a file exactly at the size limit', async () => {
    const body = Buffer.concat([
      await make('png'),
      Buffer.alloc(MAX_UPLOAD_BYTES),
    ]).subarray(0, MAX_UPLOAD_BYTES)
    expect(validateImageUpload({ contentType: 'image/png', body })).toBe('png')
  })
})

describe('sharp image processor', () => {
  const process = createSharpImageProcessor(sharp)

  it('re-encodes every supported format as WebP and strips metadata', async () => {
    const tagged = await sharp({ create: raw })
      .jpeg()
      .withExif({ IFD0: { Copyright: 'private-owner' } })
      .toBuffer()
    for (const [format, body] of [
      ['jpeg', tagged],
      ['png', await make('png')],
      ['webp', await make('webp')],
    ]) {
      const result = await process(body, format)
      expect(detectImageType(result.body)).toBe('webp')
      const meta = await sharp(result.body).metadata()
      expect(meta.format).toBe('webp')
      expect(meta.exif).toBeUndefined()
      expect([result.width, result.height]).toEqual([8, 4])
    }
  })

  it('downsizes large images without enlarging small ones', async () => {
    const large = await sharp({
      create: { width: 4096, height: 1024, channels: 3, background: '#fff' },
    })
      .png()
      .toBuffer()
    const result = await process(large, 'png')
    expect([result.width, result.height]).toEqual([1600, 400])
  })

  it('rejects truncated, mismatched and signature-only files', async () => {
    const png = await make('png')
    await expect(process(png.subarray(0, 40), 'png')).rejects.toMatchObject({
      code: 'PHOTO_CONTENT_INVALID',
    })
    await expect(process(png, 'jpeg')).rejects.toMatchObject({
      code: 'PHOTO_CONTENT_INVALID',
    })
    await expect(
      process(
        Buffer.concat([
          Buffer.from([0xff, 0xd8, 0xff]),
          Buffer.from('not an image'),
        ]),
        'jpeg',
      ),
    ).rejects.toMatchObject({ code: 'PHOTO_CONTENT_INVALID' })
  })
})
