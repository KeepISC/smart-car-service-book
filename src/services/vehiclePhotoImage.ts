// Client-side preparation of vehicle photos. The server re-validates and re-encodes every
// upload (docs/vehicle-photo-storage.md); this step only saves bandwidth and gives early,
// friendly errors, so it is never treated as a security boundary.
export const PHOTO_MAX_ORIGINAL_BYTES = 10 * 1024 * 1024
export const PHOTO_MAX_DIMENSION = 1600
const PHOTO_MAX_INPUT_PIXELS = 40_000_000
export const PHOTO_TARGET_MAX_BYTES = 400 * 1024
// Highest quality first: stop at the first result inside the target to avoid needless loss.
export const PHOTO_QUALITY_STEPS = [0.85, 0.78, 0.7, 0.6, 0.5]

export type PhotoProblem =
  'too-large' | 'unsupported-type' | 'invalid-image' | 'encode-unsupported'

export class PhotoPreparationError extends Error {
  readonly problem: PhotoProblem
  constructor(problem: PhotoProblem) {
    super(problem)
    this.name = 'PhotoPreparationError'
    this.problem = problem
  }
}

export const photoProblemMessages: Record<PhotoProblem, string> = {
  'too-large': 'This photo is larger than 10 MB. Choose a smaller photo.',
  'unsupported-type': 'Only JPEG, PNG or WebP photos are supported.',
  'invalid-image':
    'This file could not be read as an image. Choose a different photo.',
  'encode-unsupported':
    'This browser cannot prepare photos for upload. Try a different browser.',
}

export interface DecodedImage {
  width: number
  height: number
  draw: (
    context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    width: number,
    height: number,
  ) => void
  close: () => void
}

export interface PhotoImageDeps {
  decode: (file: Blob) => Promise<DecodedImage>
  encode: (
    image: DecodedImage,
    width: number,
    height: number,
    quality: number,
  ) => Promise<Blob | null>
}

export interface PreparedPhoto {
  blob: Blob
  width: number
  height: number
}

export function fitWithin(width: number, height: number, max: number) {
  const scale = Math.min(1, max / Math.max(width, height))
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

// Signature check on the real bytes; the browser-reported MIME type is only a hint.
export async function sniffImageType(file: Blob): Promise<string | null> {
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg'
  if (
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every(
      (value, index) => bytes[index] === value,
    )
  )
    return 'image/png'
  const text = String.fromCharCode(...bytes)
  if (text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP')
    return 'image/webp'
  return null
}

const browserDeps: PhotoImageDeps = {
  async decode(file) {
    if (typeof createImageBitmap === 'undefined') {
      const url = URL.createObjectURL(file)
      const image = new Image()
      try {
        await new Promise<void>((resolve, reject) => {
          image.onload = () => resolve()
          image.onerror = () =>
            reject(new PhotoPreparationError('invalid-image'))
          image.src = url
        })
        return {
          width: image.naturalWidth,
          height: image.naturalHeight,
          draw: (context, width, height) => {
            context.imageSmoothingQuality = 'high'
            context.drawImage(image, 0, 0, width, height)
          },
          close: () => URL.revokeObjectURL(url),
        }
      } catch {
        URL.revokeObjectURL(url)
        throw new PhotoPreparationError('invalid-image')
      }
    }
    let bitmap: ImageBitmap
    try {
      // Honor EXIF orientation because the re-encoded WebP drops metadata.
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    } catch {
      throw new PhotoPreparationError('invalid-image')
    }
    return {
      width: bitmap.width,
      height: bitmap.height,
      draw: (context, width, height) => {
        context.imageSmoothingQuality = 'high'
        context.drawImage(bitmap, 0, 0, width, height)
      },
      close: () => bitmap.close(),
    }
  },
  async encode(image, width, height, quality) {
    if (
      typeof OffscreenCanvas !== 'undefined' &&
      typeof OffscreenCanvas.prototype.convertToBlob === 'function'
    ) {
      const canvas = new OffscreenCanvas(width, height)
      const context = canvas.getContext('2d')
      if (!context) return null
      image.draw(context, width, height)
      return canvas.convertToBlob({ type: 'image/webp', quality })
    }
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) return null
    image.draw(context, width, height)
    return new Promise((resolve) =>
      canvas.toBlob(resolve, 'image/webp', quality),
    )
  },
}

export async function prepareVehiclePhoto(
  file: File,
  deps: PhotoImageDeps = browserDeps,
): Promise<PreparedPhoto> {
  if (file.size > PHOTO_MAX_ORIGINAL_BYTES)
    throw new PhotoPreparationError('too-large')
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type))
    throw new PhotoPreparationError('unsupported-type')
  const detected = await sniffImageType(file)
  // A renamed or mislabeled file is rejected rather than trusted.
  if (detected !== file.type) throw new PhotoPreparationError('invalid-image')
  let image: DecodedImage
  try {
    image = await deps.decode(file)
  } catch (cause) {
    throw cause instanceof PhotoPreparationError
      ? cause
      : new PhotoPreparationError('invalid-image')
  }
  try {
    if (
      !Number.isFinite(image.width) ||
      !Number.isFinite(image.height) ||
      image.width < 1 ||
      image.height < 1 ||
      image.width * image.height > PHOTO_MAX_INPUT_PIXELS
    )
      throw new PhotoPreparationError('invalid-image')
    const size = fitWithin(image.width, image.height, PHOTO_MAX_DIMENSION)
    let smallest: Blob | null = null
    for (const quality of PHOTO_QUALITY_STEPS) {
      let blob: Blob | null
      try {
        blob = await deps.encode(image, size.width, size.height, quality)
      } catch {
        throw new PhotoPreparationError('encode-unsupported')
      }
      // Browsers without WebP encoding silently return PNG; never upload that.
      if (!blob || blob.size === 0 || blob.type !== 'image/webp')
        throw new PhotoPreparationError('encode-unsupported')
      if (!smallest || blob.size < smallest.size) smallest = blob
      if (blob.size <= PHOTO_TARGET_MAX_BYTES) break
    }
    if (!smallest || smallest.size > PHOTO_MAX_ORIGINAL_BYTES)
      throw new PhotoPreparationError('too-large')
    return { blob: smallest, ...size }
  } finally {
    image.close()
  }
}
