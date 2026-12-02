import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ token: vi.fn() }))
vi.mock('./firebaseToken', () => ({
  firebaseDatabaseToken: () => mocks.token(),
}))

import {
  getVehiclePhoto,
  isAccessLost,
  removeVehiclePhoto,
  uploadVehiclePhoto,
  VehiclePhotoRequestError,
} from './vehiclePhotos'

const vehicleId = '00000000-0000-4000-8000-000000009001'
const endpoint = `https://photos.example/vehicles/${vehicleId}/photo`
const fetchMock = vi.fn()

beforeEach(() => {
  vi.stubEnv('VITE_VEHICLE_PHOTOS_URL', 'https://photos.example')
  vi.stubGlobal('fetch', fetchMock)
  mocks.token.mockResolvedValue('fictional-token')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status })
const failure = (action: Promise<unknown>) =>
  action.then(
    () => null,
    (error: VehiclePhotoRequestError) => error.failure,
  )

describe('getVehiclePhoto', () => {
  it('sends only the bearer token, with no cookies, and returns the signed URL', async () => {
    fetchMock.mockResolvedValue(
      json({
        photo: { url: 'https://signed.example/p?token=1', expiresIn: 60 },
      }),
    )
    expect(await getVehiclePhoto(vehicleId)).toEqual({
      url: 'https://signed.example/p?token=1',
      expiresIn: 60,
    })
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe(endpoint)
    expect(init).toMatchObject({
      method: 'GET',
      credentials: 'omit',
      headers: { Authorization: 'Bearer fictional-token' },
    })
  })

  it('returns null when the vehicle has no photo', async () => {
    fetchMock.mockResolvedValue(json({ photo: null }))
    expect(await getVehiclePhoto(vehicleId)).toBeNull()
  })

  it('does not treat unexpected 200 responses as "no photo"', async () => {
    for (const body of [{}, { photo: { url: 'javascript:alert(1)' } }, 'x'])
      fetchMock.mockResolvedValueOnce(json(body))
    for (let i = 0; i < 3; i++)
      expect(await failure(getVehiclePhoto(vehicleId))).toBe('unavailable')
  })

  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not-configured'],
    [429, 'rate-limited'],
    [503, 'unavailable'],
  ])('maps HTTP %i to %s', async (status, expected) => {
    fetchMock.mockResolvedValue(new Response(null, { status }))
    expect(await failure(getVehiclePhoto(vehicleId))).toBe(expected)
  })

  it('reports network failures and missing sessions', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'))
    expect(await failure(getVehiclePhoto(vehicleId))).toBe('network')
    mocks.token.mockResolvedValue(null)
    expect(await failure(getVehiclePhoto(vehicleId))).toBe('unauthorized')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    mocks.token.mockRejectedValue(new Error('verify email'))
    expect(await failure(getVehiclePhoto(vehicleId))).toBe('unauthorized')
  })

  it.each([
    undefined,
    'not a url',
    'http://photos.example',
    'https://photos.example/api',
    'https://u:p@photos.example',
  ])('refuses unsafe or missing endpoint configuration %s', async (value) => {
    vi.stubEnv('VITE_VEHICLE_PHOTOS_URL', value)
    expect(await failure(getVehiclePhoto(vehicleId))).toBe('not-configured')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects malformed vehicle ids before any request', async () => {
    expect(await failure(getVehiclePhoto('../other'))).toBe('not-configured')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await failure(getVehiclePhoto('a'.repeat(36)))).toBe(
      'not-configured',
    )
  })

  it('normalizes valid uppercase UUIDs to match the server route', async () => {
    fetchMock.mockResolvedValue(json({ photo: null }))
    await getVehiclePhoto('ABCDEF00-ABCD-ABCD-ABCD-ABCDEF000001')
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      '/vehicles/abcdef00-abcd-abcd-abcd-abcdef000001/photo',
    )
  })

  it.each([
    { url: 'https://', expiresIn: 60 },
    { url: 'https://user:password@signed.example/photo', expiresIn: 60 },
    { url: 'https://signed.example/photo' },
    { url: 'https://signed.example/photo', expiresIn: 0 },
  ])('rejects malformed signed-photo metadata %j', async (photo) => {
    fetchMock.mockResolvedValue(json({ photo }))
    expect(await failure(getVehiclePhoto(vehicleId))).toBe('unavailable')
  })

  it('allows loopback HTTP for local development', async () => {
    vi.stubEnv('VITE_VEHICLE_PHOTOS_URL', 'http://localhost:8787')
    fetchMock.mockResolvedValue(json({ photo: null }))
    await getVehiclePhoto(vehicleId)
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      `http://localhost:8787/vehicles/${vehicleId}/photo`,
    )
  })
})

describe('removeVehiclePhoto', () => {
  it('issues an authenticated DELETE', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    await removeVehiclePhoto(vehicleId)
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'DELETE' })
  })
  it('surfaces lost ownership', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 403 }))
    const error = await removeVehiclePhoto(vehicleId).catch((e) => e)
    expect(isAccessLost(error)).toBe(true)
    expect(isAccessLost(new Error('x'))).toBe(false)
  })
  it('does not treat a proxy 200 page as successful deletion', async () => {
    fetchMock.mockResolvedValue(json({}))
    expect(await failure(removeVehiclePhoto(vehicleId))).toBe('unavailable')
  })
})

describe('uploadVehiclePhoto', () => {
  class FakeXhr {
    static last: FakeXhr
    headers: Record<string, string> = {}
    upload: { onprogress?: (e: unknown) => void } = {}
    status = 200
    responseText = '{"width":1600,"height":900}'
    withCredentials = false
    method = ''
    url = ''
    body: unknown
    timeout = 0
    onload?: () => void
    onerror?: () => void
    ontimeout?: () => void
    onabort?: () => void
    constructor() {
      FakeXhr.last = this
    }
    open(method: string, url: string) {
      this.method = method
      this.url = url
    }
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value
    }
    send(body: unknown) {
      this.body = body
    }
    abort() {
      this.onabort?.()
    }
  }
  beforeEach(() => vi.stubGlobal('XMLHttpRequest', FakeXhr))
  const blob = new Blob(['webp'], { type: 'image/webp' })
  const started = async () => {
    FakeXhr.last = undefined as unknown as FakeXhr
    const progress = vi.fn()
    const controller = new AbortController()
    const promise = uploadVehiclePhoto(
      vehicleId,
      blob,
      progress,
      controller.signal,
    )
    await vi.waitFor(() => expect(FakeXhr.last?.body).toBeDefined())
    return { promise, progress, controller, xhr: FakeXhr.last }
  }

  it('PUTs the WebP with bearer auth and reports progress', async () => {
    const { promise, progress, xhr } = await started()
    expect(xhr.method).toBe('PUT')
    expect(xhr.url).toBe(endpoint)
    expect(xhr.headers).toEqual({
      Authorization: 'Bearer fictional-token',
      'Content-Type': 'image/webp',
    })
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 4 })
    xhr.upload.onprogress?.({ lengthComputable: false, loaded: 0, total: 0 })
    xhr.onload?.()
    await promise
    expect(progress).toHaveBeenCalledTimes(1)
    expect(progress).toHaveBeenCalledWith(0.25)
  })

  it.each([
    [413, 'too-large'],
    [415, 'unsupported'],
    [403, 'forbidden'],
    [404, 'not-configured'],
    [429, 'rate-limited'],
    [503, 'unavailable'],
  ])('maps upload status %i to %s', async (status, expected) => {
    const { promise, xhr } = await started()
    xhr.status = status
    xhr.onload?.()
    expect(await failure(promise)).toBe(expected)
  })

  it('reports network errors and aborts', async () => {
    let run = await started()
    run.xhr.onerror?.()
    expect(await failure(run.promise)).toBe('network')
    run = await started()
    run.controller.abort()
    expect(await failure(run.promise)).toBe('network')
  })
  it.each(['<html>proxy</html>', '{}', '{"width":2000,"height":900}'])(
    'rejects malformed upload success responses %s',
    async (response) => {
      const { promise, xhr } = await started()
      xhr.responseText = response
      xhr.onload?.()
      expect(await failure(promise)).toBe('unavailable')
    },
  )
  it('does not send an upload canceled while waiting for the Firebase token', async () => {
    let finish!: (value: string) => void
    mocks.token.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve
        }),
    )
    const controller = new AbortController()
    const promise = uploadVehiclePhoto(
      vehicleId,
      blob,
      vi.fn(),
      controller.signal,
    )
    controller.abort()
    finish('fictional-token')
    expect(await failure(promise)).toBe('network')
  })
  it('removes its abort listener after completion', async () => {
    const { promise, controller, xhr } = await started()
    const abort = vi.spyOn(xhr, 'abort')
    xhr.onload?.()
    await promise
    controller.abort()
    expect(abort).not.toHaveBeenCalled()
    expect(xhr.withCredentials).toBe(false)
  })
})
