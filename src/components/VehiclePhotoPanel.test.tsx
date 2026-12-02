import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VehiclePhotoPanel } from './VehiclePhotoPanel'
import { PhotoPreparationError } from '../services/vehiclePhotoImage'
import { VehiclePhotoRequestError } from '../services/vehiclePhotos'
import type { Vehicle } from '../types/vehicle'

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  upload: vi.fn(),
  remove: vi.fn(),
  prepare: vi.fn(),
}))
vi.mock('../services/vehiclePhotos', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/vehiclePhotos')>()),
  getVehiclePhoto: (...args: unknown[]) => mocks.get(...args),
  uploadVehiclePhoto: (...args: unknown[]) => mocks.upload(...args),
  removeVehiclePhoto: (...args: unknown[]) => mocks.remove(...args),
}))
vi.mock('../services/vehiclePhotoImage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/vehiclePhotoImage')>()),
  prepareVehiclePhoto: (...args: unknown[]) => mocks.prepare(...args),
}))

const vehicle = {
  id: '00000000-0000-4000-8000-000000009001',
  type: 'car',
  make: 'Fictional',
  model: 'Audit',
} as Vehicle
const onAccessLost = vi.fn()
const png = () => new File(['x'], 'car.png', { type: 'image/png' })
const prepared = {
  blob: new Blob(['webp'], { type: 'image/webp' }),
  width: 1600,
  height: 900,
}
const denied = () => new VehiclePhotoRequestError('forbidden')

beforeEach(() => {
  vi.clearAllMocks()
  mocks.get.mockResolvedValue(null)
  mocks.upload.mockResolvedValue(undefined)
  mocks.remove.mockResolvedValue(undefined)
  mocks.prepare.mockResolvedValue(prepared)
  vi.stubGlobal(
    'URL',
    Object.assign(class extends URL {}, {
      createObjectURL: vi.fn(() => 'blob:preview'),
      revokeObjectURL: vi.fn(),
    }),
  )
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const renderPanel = () =>
  render(<VehiclePhotoPanel vehicle={vehicle} onAccessLost={onAccessLost} />)
const choose = async (file: File = png()) => {
  await act(async () => {
    fireEvent.change(screen.getByLabelText('Choose a vehicle photo'), {
      target: { files: [file] },
    })
  })
}

describe('VehiclePhotoPanel', () => {
  it('shows a placeholder and an add action when there is no photo', async () => {
    renderPanel()
    expect(await screen.findByText('No photo yet')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add photo' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /remove photo/i })).toBeNull()
    expect(mocks.get).toHaveBeenCalledWith(vehicle.id, expect.any(AbortSignal))
  })

  it('shows the current photo with replace and remove actions', async () => {
    mocks.get.mockResolvedValue({ url: 'https://signed.example/p' })
    renderPanel()
    expect(
      await screen.findByAltText('Photo of Fictional Audit'),
    ).toHaveAttribute('src', 'https://signed.example/p')
    expect(
      screen.getByRole('button', { name: 'Replace photo' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /remove photo/i }),
    ).toBeInTheDocument()
  })

  it('previews the prepared photo, uploads with progress and refreshes', async () => {
    renderPanel()
    await screen.findByText('No photo yet')
    mocks.upload.mockImplementation(async (_id, _blob, onProgress) => {
      onProgress(0.5)
      mocks.get.mockResolvedValue({ url: 'https://signed.example/new' })
    })
    await choose()
    expect(
      await screen.findByAltText('Preview of new photo for Fictional Audit'),
    ).toHaveAttribute('src', 'blob:preview')
    expect(screen.getByRole('status')).toHaveTextContent('1600 × 900 px')
    fireEvent.click(screen.getByRole('button', { name: 'Save photo' }))
    expect(mocks.upload).toHaveBeenCalledWith(
      vehicle.id,
      prepared.blob,
      expect.any(Function),
      expect.any(AbortSignal),
    )
    expect(await screen.findByText('Photo saved.')).toBeInTheDocument()
    expect(
      await screen.findByAltText('Photo of Fictional Audit'),
    ).toHaveAttribute('src', 'https://signed.example/new')
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview')
  })

  it('shows a saving state and disables controls during upload', async () => {
    renderPanel()
    await screen.findByText('No photo yet')
    let finish!: () => void
    mocks.upload.mockImplementation(
      (_id, _blob, onProgress) =>
        new Promise<void>((resolve) => {
          onProgress(0.4)
          finish = resolve
        }),
    )
    await choose()
    fireEvent.click(await screen.findByRole('button', { name: 'Save photo' }))
    expect(
      await screen.findByRole('button', { name: 'Saving… 40%' }),
    ).toBeDisabled()
    expect(
      screen.getByRole('progressbar', { name: 'Photo upload progress' }),
    ).toHaveValue(0.4)
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await act(async () => finish())
    await screen.findByText('Photo saved.')
  })

  it('keeps the prepared photo and offers retry after an upload failure', async () => {
    renderPanel()
    await screen.findByText('No photo yet')
    mocks.upload.mockRejectedValueOnce(new VehiclePhotoRequestError('network'))
    await choose()
    fireEvent.click(await screen.findByRole('button', { name: 'Save photo' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'could not be reached',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Retry save' }))
    expect(await screen.findByText('Photo saved.')).toBeInTheDocument()
    expect(mocks.upload).toHaveBeenCalledTimes(2)
    expect(mocks.prepare).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['too-large', 'larger than 10 MB'],
    ['unsupported-type', 'JPEG, PNG or WebP'],
    ['invalid-image', 'could not be read'],
  ] as const)(
    'shows validation error for %s and keeps the current photo',
    async (problem, text) => {
      mocks.get.mockResolvedValue({ url: 'https://signed.example/p' })
      mocks.prepare.mockRejectedValue(new PhotoPreparationError(problem))
      renderPanel()
      await screen.findByAltText('Photo of Fictional Audit')
      await choose()
      expect(await screen.findByRole('alert')).toHaveTextContent(text)
      expect(mocks.upload).not.toHaveBeenCalled()
      expect(
        screen.getByAltText('Photo of Fictional Audit'),
      ).toBeInTheDocument()
    },
  )

  it('cancels a preview without uploading', async () => {
    renderPanel()
    await screen.findByText('No photo yet')
    await choose()
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(mocks.upload).not.toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: 'Add photo' }),
    ).toBeInTheDocument()
  })

  it('confirms before removing and refreshes afterwards', async () => {
    mocks.get.mockResolvedValue({ url: 'https://signed.example/p' })
    renderPanel()
    await screen.findByAltText('Photo of Fictional Audit')
    fireEvent.click(screen.getByRole('button', { name: /remove photo/i }))
    expect(mocks.remove).not.toHaveBeenCalled()
    mocks.get.mockResolvedValue(null)
    fireEvent.click(screen.getByRole('button', { name: 'Yes, remove photo' }))
    expect(mocks.remove).toHaveBeenCalledWith(
      vehicle.id,
      expect.any(AbortSignal),
    )
    expect(await screen.findByText('Photo removed.')).toBeInTheDocument()
    expect(await screen.findByText('No photo yet')).toBeInTheDocument()
  })

  it('shows removal failures and allows retry', async () => {
    mocks.get.mockResolvedValue({ url: 'https://signed.example/p' })
    mocks.remove.mockRejectedValueOnce(
      new VehiclePhotoRequestError('unavailable'),
    )
    renderPanel()
    await screen.findByAltText('Photo of Fictional Audit')
    fireEvent.click(screen.getByRole('button', { name: /remove photo/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Yes, remove photo' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'photo service failed',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Yes, remove photo' }))
    expect(await screen.findByText('Photo removed.')).toBeInTheDocument()
  })

  it('reports lost ownership when saving, removing or loading', async () => {
    mocks.get.mockResolvedValue({ url: 'https://signed.example/p' })
    mocks.upload.mockRejectedValue(denied())
    mocks.remove.mockRejectedValue(denied())
    renderPanel()
    await screen.findByAltText('Photo of Fictional Audit')
    await choose()
    fireEvent.click(await screen.findByRole('button', { name: 'Save photo' }))
    await waitFor(() => expect(onAccessLost).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('alert')).toHaveTextContent('no longer have access')
  })

  it('reports lost access when the initial load is denied', async () => {
    mocks.get.mockRejectedValue(denied())
    renderPanel()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'no longer have access',
    )
    expect(onAccessLost).toHaveBeenCalledTimes(1)
  })

  it('offers retry when loading fails', async () => {
    mocks.get.mockRejectedValueOnce(new VehiclePhotoRequestError('network'))
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No photo yet')).toBeInTheDocument()
    expect(onAccessLost).not.toHaveBeenCalled()
  })

  it('fetches a fresh signed URL once when the image fails to load', async () => {
    mocks.get
      .mockResolvedValueOnce({ url: 'https://signed.example/old' })
      .mockResolvedValue({ url: 'https://signed.example/fresh' })
    renderPanel()
    fireEvent.error(await screen.findByAltText('Photo of Fictional Audit'))
    await waitFor(() =>
      expect(screen.getByAltText('Photo of Fictional Audit')).toHaveAttribute(
        'src',
        'https://signed.example/fresh',
      ),
    )
    fireEvent.error(screen.getByAltText('Photo of Fictional Audit'))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'could not be displayed',
    )
    expect(mocks.get).toHaveBeenCalledTimes(2)
  })

  it('does not create a leaked preview when decoding finishes after unmount', async () => {
    let finish!: (value: typeof prepared) => void
    mocks.prepare.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const { unmount } = renderPanel()
    await screen.findByText('No photo yet')
    await choose()
    unmount()
    await act(async () => finish(prepared))
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })
  it('aborts in-flight uploads and revokes previews on unmount without showing stale success', async () => {
    let finish!: () => void
    mocks.upload.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    const { unmount } = renderPanel()
    await screen.findByText('No photo yet')
    await choose()
    fireEvent.click(await screen.findByRole('button', { name: 'Save photo' }))
    const signal = mocks.upload.mock.calls[0][3] as AbortSignal
    unmount()
    expect(signal.aborted).toBe(true)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview')
    await act(async () => finish())
    expect(mocks.get).toHaveBeenCalledTimes(1)
  })
  it('clears a previous image and disables changes when removal loses ownership', async () => {
    mocks.get.mockResolvedValue({ url: 'https://signed.example/p' })
    mocks.remove.mockRejectedValueOnce(denied())
    renderPanel()
    await screen.findByAltText('Photo of Fictional Audit')
    fireEvent.click(screen.getByRole('button', { name: 'Remove photo' }))
    fireEvent.click(screen.getByRole('button', { name: 'Yes, remove photo' }))
    await screen.findByRole('alert')
    expect(onAccessLost).toHaveBeenCalledOnce()
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.getByRole('button', { name: 'Add photo' })).toBeDisabled()
  })
  it('ignores late reads for a vehicle after navigating to another', async () => {
    let finish!: (photo: { url: string }) => void
    mocks.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const { rerender } = renderPanel()
    rerender(
      <VehiclePhotoPanel
        vehicle={{ ...vehicle, id: '00000000-0000-4000-8000-000000009002' }}
        onAccessLost={onAccessLost}
      />,
    )
    await screen.findByText('No photo yet')
    await act(async () => finish({ url: 'https://signed.example/old-vehicle' }))
    expect(screen.queryByRole('img')).toBeNull()
  })
})
