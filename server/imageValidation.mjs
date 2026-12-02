export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024
export const MAX_INPUT_PIXELS = 40_000_000

export class VehiclePhotoError extends Error {
  constructor(code, status) {
    super(code)
    this.code = code
    this.status = status
  }
}

const mimeByType = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
}

// Identify the real format from file signatures. The declared Content-Type and file
// extension are attacker-controlled and are only compared against this result.
export function detectImageType(buffer) {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  )
    return 'jpeg'
  if (
    buffer.length >= 8 &&
    buffer
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return 'png'
  if (
    buffer.length >= 12 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
  )
    return 'webp'
  return null
}

export function validateImageUpload({ contentType, body }) {
  if (!Buffer.isBuffer(body) || body.length === 0)
    throw new VehiclePhotoError('PHOTO_EMPTY', 400)
  if (body.length > MAX_UPLOAD_BYTES)
    throw new VehiclePhotoError('PHOTO_TOO_LARGE', 413)
  const declared = String(contentType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase()
  if (!Object.values(mimeByType).includes(declared))
    throw new VehiclePhotoError('PHOTO_TYPE_UNSUPPORTED', 415)
  const detected = detectImageType(body)
  if (!detected || mimeByType[detected] !== declared)
    throw new VehiclePhotoError('PHOTO_CONTENT_INVALID', 415)
  return detected
}
