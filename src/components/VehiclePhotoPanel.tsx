import { useCallback, useEffect, useRef, useState } from 'react'
import { Bike, Camera, CarFront, LoaderCircle, Trash2 } from 'lucide-react'
import {
  PhotoPreparationError,
  photoProblemMessages,
  prepareVehiclePhoto,
  type PreparedPhoto,
} from '../services/vehiclePhotoImage'
import {
  getVehiclePhoto,
  isAccessLost,
  removeVehiclePhoto,
  uploadVehiclePhoto,
  vehiclePhotoFailureMessages,
  VehiclePhotoRequestError,
  type VehiclePhoto,
} from '../services/vehiclePhotos'
import type { Vehicle } from '../types/vehicle'

type Props = { vehicle: Vehicle; onAccessLost: () => void }
type Candidate = PreparedPhoto & { previewUrl: string }
type Phase = 'idle' | 'processing' | 'uploading' | 'removing'

function kilobytes(bytes: number) {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

export function VehiclePhotoPanel({ vehicle, onAccessLost }: Props) {
  const [photo, setPhoto] = useState<VehiclePhoto | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [candidate, setCandidate] = useState<Candidate | null>(null)
  const [phase, setPhase] = useState<Phase>('idle')
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [accessDenied, setAccessDenied] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const generation = useRef(0)
  const lifetime = useRef(0)
  const readController = useRef<AbortController | null>(null)
  const mutationController = useRef<AbortController | null>(null)
  const imageRetried = useRef(false)
  // Latest callback without re-triggering photo loads when the parent re-renders.
  const accessLost = useRef(onAccessLost)
  useEffect(() => {
    accessLost.current = onAccessLost
  })
  const previewUrl = useRef<string | null>(null)
  const busy = phase !== 'idle'
  const Placeholder = vehicle.type === 'car' ? CarFront : Bike

  const discardCandidate = useCallback(() => {
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current)
    previewUrl.current = null
    setCandidate(null)
    setProgress(0)
  }, [])

  const handleFailure = useCallback(
    (cause: unknown, fallback: string) => {
      // The server cannot distinguish "not yours" from "gone", so both end the session
      // for this vehicle and let the page re-check access.
      if (isAccessLost(cause)) {
        setPhoto(null)
        discardCandidate()
        setAccessDenied(true)
        setConfirmRemove(false)
        accessLost.current()
      }
      return cause instanceof VehiclePhotoRequestError
        ? vehiclePhotoFailureMessages[cause.failure]
        : fallback
    },
    [discardCandidate],
  )

  const load = useCallback(
    (imageRetry = false) => {
      const request = ++generation.current
      readController.current?.abort()
      const controller = new AbortController()
      readController.current = controller
      if (!imageRetry) imageRetried.current = false
      getVehiclePhoto(vehicle.id, controller.signal)
        .then((value) => {
          if (request !== generation.current) return
          setPhoto(value)
        })
        .catch((cause) => {
          if (request !== generation.current) return
          setLoadError(
            handleFailure(cause, 'Unable to load the vehicle photo.'),
          )
        })
        .finally(() => {
          if (request === generation.current) setLoading(false)
        })
    },
    [vehicle.id, handleFailure],
  )

  const invalidate = useCallback(() => {
    generation.current++
    lifetime.current++
    readController.current?.abort()
    mutationController.current?.abort()
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current)
    previewUrl.current = null
  }, [])

  useEffect(() => {
    load()
    return invalidate
  }, [load, invalidate])

  function reloadPhoto(imageRetry = false) {
    setLoading(true)
    setLoadError('')
    load(imageRetry)
  }

  async function handleFile(file: File | undefined) {
    if (!file || busy || loading || accessDenied) return
    const request = lifetime.current
    setError('')
    setSuccess('')
    setConfirmRemove(false)
    discardCandidate()
    setPhase('processing')
    try {
      const prepared = await prepareVehiclePhoto(file)
      if (request !== lifetime.current) return
      const url = URL.createObjectURL(prepared.blob)
      previewUrl.current = url
      setCandidate({ ...prepared, previewUrl: url })
    } catch (cause) {
      if (request !== lifetime.current) return
      setError(
        cause instanceof PhotoPreparationError
          ? photoProblemMessages[cause.problem]
          : photoProblemMessages['invalid-image'],
      )
    } finally {
      if (request === lifetime.current) setPhase('idle')
      // Allows choosing the same file again after an error.
      if (input.current) input.current.value = ''
    }
  }

  async function save() {
    if (!candidate || busy || accessDenied) return
    const request = lifetime.current
    const controller = new AbortController()
    mutationController.current = controller
    setError('')
    setProgress(0)
    setPhase('uploading')
    try {
      await uploadVehiclePhoto(
        vehicle.id,
        candidate.blob,
        (value) => {
          if (request === lifetime.current) setProgress(value)
        },
        controller.signal,
      )
      if (request !== lifetime.current) return
      discardCandidate()
      setSuccess('Photo saved.')
      reloadPhoto()
    } catch (cause) {
      if (request !== lifetime.current) return
      // The prepared photo is kept so the user can retry without re-selecting it.
      setError(handleFailure(cause, 'Unable to save the photo. Try again.'))
    } finally {
      if (request === lifetime.current) setPhase('idle')
    }
  }

  async function remove() {
    if (busy || accessDenied) return
    const request = lifetime.current
    const controller = new AbortController()
    mutationController.current = controller
    setError('')
    setSuccess('')
    setPhase('removing')
    try {
      await removeVehiclePhoto(vehicle.id, controller.signal)
      if (request !== lifetime.current) return
      setConfirmRemove(false)
      setPhoto(null)
      setSuccess('Photo removed.')
      reloadPhoto()
    } catch (cause) {
      if (request !== lifetime.current) return
      setError(handleFailure(cause, 'Unable to remove the photo. Try again.'))
    } finally {
      if (request === lifetime.current) setPhase('idle')
    }
  }

  function handleImageError() {
    if (busy || accessDenied) return
    // Signed URLs expire after about a minute; fetch a fresh one once before giving up.
    if (imageRetried.current) {
      setLoadError('The photo could not be displayed.')
      setPhoto(null)
      return
    }
    imageRetried.current = true
    reloadPhoto(true)
  }

  const shown = candidate?.previewUrl ?? photo?.url
  const label = `${vehicle.make} ${vehicle.model}`
  return (
    <section className="detail-art vehicle-photo" aria-label="Vehicle photo">
      <div className="vehicle-photo-frame">
        {shown ? (
          <img
            src={shown}
            alt={
              candidate
                ? `Preview of new photo for ${label}`
                : `Photo of ${label}`
            }
            onError={candidate ? undefined : handleImageError}
          />
        ) : (
          <div className="vehicle-photo-placeholder">
            <Placeholder size={140} strokeWidth={0.8} aria-hidden="true" />
            {loading ? (
              <span className="muted">Loading photo…</span>
            ) : (
              <span className="pill">
                {loadError || accessDenied
                  ? 'Photo unavailable'
                  : 'No photo yet'}
              </span>
            )}
          </div>
        )}
      </div>
      <div className="vehicle-photo-controls">
        <input
          ref={input}
          type="file"
          className="vehicle-photo-input"
          accept="image/jpeg,image/png,image/webp"
          aria-label="Choose a vehicle photo"
          tabIndex={-1}
          disabled={busy || loading || accessDenied}
          onChange={(event) => void handleFile(event.target.files?.[0])}
        />
        {candidate ? (
          <>
            <p className="muted" role="status">
              Ready to save · {candidate.width} × {candidate.height} px ·{' '}
              {kilobytes(candidate.blob.size)}
            </p>
            {phase === 'uploading' && (
              <progress
                value={progress}
                max={1}
                aria-label="Photo upload progress"
              />
            )}
            <div className="form-actions">
              <button
                type="button"
                className="button secondary button-small"
                disabled={busy}
                onClick={discardCandidate}
              >
                Cancel
              </button>
              <button
                type="button"
                className="button button-small"
                disabled={busy}
                onClick={() => void save()}
              >
                {phase === 'uploading'
                  ? `Saving… ${Math.round(progress * 100)}%`
                  : error
                    ? 'Retry save'
                    : 'Save photo'}
              </button>
            </div>
          </>
        ) : confirmRemove ? (
          <div role="group" aria-label="Confirm photo removal">
            <p>Remove this photo?</p>
            <div className="form-actions">
              <button
                type="button"
                className="button secondary button-small"
                disabled={busy}
                onClick={() => setConfirmRemove(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="button danger button-small"
                disabled={busy}
                onClick={() => void remove()}
              >
                {phase === 'removing' ? 'Removing…' : 'Yes, remove photo'}
              </button>
            </div>
          </div>
        ) : (
          <div className="form-actions">
            <button
              type="button"
              className="button secondary button-small"
              disabled={busy || loading || accessDenied}
              onClick={() => input.current?.click()}
            >
              {phase === 'processing' ? (
                <LoaderCircle size={14} aria-hidden="true" />
              ) : (
                <Camera size={14} aria-hidden="true" />
              )}
              {phase === 'processing'
                ? 'Preparing…'
                : photo
                  ? 'Replace photo'
                  : 'Add photo'}
            </button>
            {photo && (
              <button
                type="button"
                className="button secondary button-small danger-text"
                disabled={busy}
                onClick={() => {
                  setSuccess('')
                  setError('')
                  setConfirmRemove(true)
                }}
              >
                <Trash2 size={14} aria-hidden="true" />
                Remove photo
              </button>
            )}
          </div>
        )}
        {success && (
          <p className="service-feedback success" role="status">
            {success}
          </p>
        )}
        {error && (
          <p className="service-feedback error" role="alert">
            {error}
          </p>
        )}
        {loadError && !candidate && (
          <p className="service-feedback error" role="alert">
            {loadError}{' '}
            {!accessDenied && (
              <button
                type="button"
                className="button secondary button-small"
                disabled={busy || loading}
                onClick={() => {
                  imageRetried.current = false
                  reloadPhoto()
                }}
              >
                Retry
              </button>
            )}
          </p>
        )}
      </div>
    </section>
  )
}
