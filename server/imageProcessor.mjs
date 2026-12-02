import { MAX_INPUT_PIXELS, VehiclePhotoError } from './imageValidation.mjs'

export const PHOTO_MAX_DIMENSION = 1600

// Decode and re-encode every upload as WebP. Re-encoding proves the bytes are a real
// decodable image, drops metadata (EXIF/GPS) and discards any polyglot/trailing payload.
// `sharp` is injected so tests and future processors do not depend on the native module.
export function createSharpImageProcessor(sharp) {
  return async function processImage(body, expectedFormat) {
    try {
      const input = sharp(body, {
        limitInputPixels: MAX_INPUT_PIXELS,
        failOn: 'error',
        animated: false,
      })
      const { format } = await input.metadata()
      if (format !== expectedFormat) throw new Error('format mismatch')
      const { data, info } = await input
        .timeout({ seconds: 10 })
        .rotate() // Apply EXIF orientation before metadata is dropped.
        .resize(PHOTO_MAX_DIMENSION, PHOTO_MAX_DIMENSION, {
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: 82 })
        .toBuffer({ resolveWithObject: true })
      return { body: data, width: info.width, height: info.height }
    } catch {
      // Never expose decoder diagnostics.
      throw new VehiclePhotoError('PHOTO_CONTENT_INVALID', 415)
    }
  }
}
