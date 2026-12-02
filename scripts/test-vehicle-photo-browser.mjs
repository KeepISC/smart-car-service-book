/* global document, innerWidth, createImageBitmap, getComputedStyle */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import sharp from 'sharp'
import { pathToFileURL } from 'node:url'
const { chromium } = await import(
  process.env.SCSB_PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.SCSB_PLAYWRIGHT_MODULE).href
    : new URL(
        '../.tmp/browser-tools/node_modules/playwright/index.mjs',
        import.meta.url,
      ).href
)
import { vehiclePhotoHandler } from '../server/vehiclePhotoHttp.mjs'
import { authenticatePhotoIdentity } from '../server/provisioning.mjs'
import { createVehiclePhotoService } from '../server/vehiclePhotoService.mjs'
import { createSharpImageProcessor } from '../server/imageProcessor.mjs'
import { VehiclePhotoError } from '../server/imageValidation.mjs'

// Isolated Task 8 only. Real browser/canvas, photo client, HTTP handler and Sharp.
// Firebase Admin, the mapping query, repository and object store are fictional ports.
// All non-loopback network traffic is blocked (the fixture image origin is fulfilled).
const vehicle = {
  id: '00000000-0000-4000-8000-000000008801',
  owner_id: '00000000-0000-4000-8000-000000008802',
  year: 2020,
  make: 'Fictional',
  model: 'Photo smoke',
  engine: 'Example',
  type: 'car',
  mileage: 10000,
  license_plate: null,
  vin: null,
}
const identity = {
  uid: 'fictional-photo-browser',
  sub: 'fictional-photo-browser',
  aud: 'fictional-project',
  iss: 'https://securetoken.google.com/fictional-project',
  exp: Date.now() / 1000 + 3600,
  email_verified: true,
  role: 'authenticated',
  app_owner_id: vehicle.owner_id,
}
const credentials = {
  projectId: 'fictional-project',
  auth: {
    verifyIdToken: async (token, revoked) => {
      assert.equal(token, 'fictional-browser-token')
      assert.equal(revoked, true)
      return identity
    },
    getUser: async (uid) => ({
      uid,
      disabled: false,
      emailVerified: true,
      customClaims: { role: 'authenticated', app_owner_id: vehicle.owner_id },
    }),
  },
  database: {
    query: async (_sql, params) => {
      assert.deepEqual(params, ['fictional-photo-browser', 'fictional-project'])
      return { rows: [{ owner_id: vehicle.owner_id }] }
    },
  },
}
const state = {
  clock: Date.now(),
  photo: null,
  queue: [],
  objects: new Map(),
  denied: false,
  requests: [],
  authCalls: 0,
}
const authorize = (token, id) => {
  if (token !== 'fictional-browser-token' || id !== vehicle.id || state.denied)
    throw new VehiclePhotoError('PHOTO_FORBIDDEN', 403)
}
const repository = {
  reserve: async (token, id) => {
    authorize(token, id)
    return `${id}/${randomUUID()}.webp`
  },
  commit: async (token, id, path) => {
    authorize(token, id)
    if (state.photo)
      state.queue.push({ id: randomUUID(), object_path: state.photo })
    state.photo = path
  },
  read: async (token, id) => {
    authorize(token, id)
    return state.photo
      ? { url: `https://task8-fixture.invalid/${state.photo}`, expiresIn: 60 }
      : null
  },
  remove: async (token, id) => {
    authorize(token, id)
    if (state.photo)
      state.queue.push({ id: randomUUID(), object_path: state.photo })
    state.photo = null
  },
  claimCleanup: async () => state.queue,
  completeCleanup: async () => {
    state.queue = []
  },
}
const photos = createVehiclePhotoService({
  repository,
  storage: {
    upload: async (path, body, mime) => {
      assert.equal(mime, 'image/webp')
      const meta = await sharp(body).metadata()
      assert.ok(meta.width <= 1600 && meta.height <= 1600)
      assert.equal(meta.exif, undefined)
      state.objects.set(path, body)
    },
    remove: async (paths) =>
      paths.forEach((path) => state.objects.delete(path)),
  },
  processImage: createSharpImageProcessor(sharp),
})
const allowedOrigins = []
const handler = vehiclePhotoHandler({
  allowedOrigins,
  photos,
  authenticate: async (token) => {
    state.authCalls++
    return authenticatePhotoIdentity(token, credentials)
  },
  now: () => state.clock,
})
const http = createHttpServer((request, response) => {
  state.requests.push({ method: request.method, path: request.url })
  return handler(request, response)
})
const value = (data) => JSON.stringify(data)
const mocks = {
  '/src/services/firebaseToken.ts': `export const firebaseDatabaseToken=async()=> 'fictional-browser-token'`,
  '/src/services/vehicles.ts': `export const getVehicle=async()=>(${value(vehicle)}); export const updateVehicleMileage=async v=>v; export const deleteVehicle=async()=>{}; export const loadVehicleMileageHistory=async()=>[]`,
  '/src/components/AuthProvider.tsx': `export const useAuth=()=>({session:{user:{email:'fictional@example.invalid'}}})`,
  '/src/hooks/useOwnershipWatch.ts': 'export const useOwnershipWatch=()=>{}',
  '/src/hooks/usePlatformAdministrator.ts':
    'export const usePlatformAdministrator=()=>false',
  '/src/components/NotificationCenter.tsx':
    'export const NotificationCenter=()=>null',
  '/src/components/MaintenancePanel.tsx':
    'export const MaintenancePanel=()=>null',
  '/src/components/ServiceHistoryPanel.tsx':
    'export const ServiceHistoryPanel=()=>null',
  '/src/components/TransferOwnershipPanel.tsx':
    'export const TransferOwnershipPanel=()=>null',
  '/src/components/RepairShopConnections.tsx':
    'export const RepairShopConnections=()=>null',
}
const root = '.tmp/task8-smoke'
await mkdir(root, { recursive: true })
await mkdir(`${root}/empty-env`, { recursive: true })
await writeFile(
  `${root}/index.html`,
  '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/.tmp/task8-smoke/app.tsx"></script></body></html>',
)
await writeFile(
  `${root}/app.tsx`,
  `import React from 'react';import {createRoot} from 'react-dom/client';import {MemoryRouter,Routes,Route} from 'react-router-dom';import {Layout} from '/src/components/Layout';import {VehicleDetails} from '/src/pages/VehicleDetails';import '/src/styles.css';createRoot(document.getElementById('root')).render(<MemoryRouter initialEntries={['/vehicles/${vehicle.id}']}><Routes><Route element={<Layout/>}><Route path='/vehicles/:id' element={<VehicleDetails/>}/></Route></Routes></MemoryRouter>)`,
)
let vite, browser
const report = []
const layoutOnly = process.argv.includes('--layout-only')
try {
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const backend = `http://127.0.0.1:${http.address().port}`
  vite = await createServer({
    configFile: false,
    envDir: `${root}/empty-env`,
    plugins: [react(), tailwindcss()],
    define: {
      'import.meta.env.VITE_VEHICLE_PHOTOS_ENABLED': JSON.stringify('true'),
      'import.meta.env.VITE_SERVICE_HISTORY_ENABLED': JSON.stringify('false'),
      'import.meta.env.VITE_VEHICLE_PHOTOS_URL': JSON.stringify(backend),
    },
    server: { host: '127.0.0.1', port: 0, hmr: false },
  })
  await vite.listen()
  const frontend = `http://127.0.0.1:${vite.httpServer.address().port}`
  allowedOrigins.push(frontend)
  browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.SCSB_BROWSER_EXECUTABLE ??
      (process.platform === 'win32'
        ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
        : undefined),
  })
  const png = await sharp({
    create: { width: 3200, height: 1600, channels: 3, background: '#3870a0' },
  })
    .png()
    .toBuffer()
  const jpeg = await sharp({
    create: { width: 3200, height: 1600, channels: 3, background: '#b07b34' },
  })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer()
  const webp = await sharp({
    create: { width: 640, height: 480, channels: 3, background: '#34803d' },
  })
    .webp()
    .toBuffer()
  for (const width of layoutOnly ? [320, 1280] : [320, 375, 768, 1280])
    for (const theme of ['light', 'dark']) {
      state.clock += 60001
      state.photo = null
      state.denied = false
      state.queue = []
      state.objects.clear()
      state.requests = []
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        colorScheme: theme,
      })
      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url())
        if (url.hostname === 'task8-fixture.invalid') {
          const body = state.objects.get(url.pathname.slice(1))
          return route.fulfill(
            body
              ? { status: 200, contentType: 'image/webp', body }
              : { status: 404, body: '' },
          )
        }
        if (
          url.hostname !== '127.0.0.1' ||
          ![new URL(frontend).port, new URL(backend).port].includes(url.port)
        )
          return route.abort()
        if (url.port === new URL(frontend).port && mocks[url.pathname])
          return route.fulfill({
            contentType: 'application/javascript',
            body: mocks[url.pathname],
          })
        return route.continue()
      })
      await page.goto(`${frontend}/${root}/index.html`)
      await page.evaluate(
        (theme) =>
          document.documentElement.classList.toggle('dark', theme === 'dark'),
        theme,
      )
      await page
        .getByRole('button', { name: 'Add photo', exact: true })
        .waitFor()
      await page.getByRole('button', { name: 'Add photo', exact: true }).focus()
      assert.equal(
        await page
          .getByRole('button', { name: 'Add photo', exact: true })
          .evaluate((button) => button === document.activeElement),
        true,
      )
      const fits = async (label) =>
        assert.equal(
          await page.evaluate(
            () => document.documentElement.scrollWidth > innerWidth + 1,
          ),
          false,
          `${width}px ${theme} ${label} overflows`,
        )
      await fits('empty')
      if (!layoutOnly && width === 320 && theme === 'light') {
        const encoded = await page.evaluate(
          async (fixtures) => {
            const { prepareVehiclePhoto, PHOTO_MAX_ORIGINAL_BYTES } =
              await import('/src/services/vehiclePhotoImage.ts')
            const results = []
            for (const fixture of fixtures) {
              const bytes = Uint8Array.from(atob(fixture.base64), (c) =>
                c.charCodeAt(0),
              )
              const source = new File([bytes], fixture.name, {
                type: fixture.mime,
              })
              const prepared = await prepareVehiclePhoto(source)
              const output = await createImageBitmap(prepared.blob)
              results.push({
                name: fixture.name,
                width: prepared.width,
                height: prepared.height,
                decoded: [output.width, output.height],
                mime: prepared.blob.type,
                size: prepared.blob.size,
              })
              output.close()
            }
            const bitmap = globalThis.createImageBitmap
            const canvas = globalThis.OffscreenCanvas
            try {
              globalThis.createImageBitmap = undefined
              globalThis.OffscreenCanvas = undefined
              const source = new File(
                [
                  Uint8Array.from(atob(fixtures[1].base64), (c) =>
                    c.charCodeAt(0),
                  ),
                ],
                'fallback.jpg',
                { type: 'image/jpeg' },
              )
              const prepared = await prepareVehiclePhoto(source)
              results.push({
                name: 'HTML fallback',
                width: prepared.width,
                height: prepared.height,
                mime: prepared.blob.type,
                size: prepared.blob.size,
              })
            } finally {
              globalThis.createImageBitmap = bitmap
              globalThis.OffscreenCanvas = canvas
            }
            try {
              await prepareVehiclePhoto(
                new File(
                  [new Uint8Array(PHOTO_MAX_ORIGINAL_BYTES + 1)],
                  'oversize.png',
                  { type: 'image/png' },
                ),
              )
              throw new Error('Oversize accepted')
            } catch (error) {
              if (error.problem !== 'too-large') throw error
            }
            return results
          },
          [
            { name: 'PNG', mime: 'image/png', base64: png.toString('base64') },
            {
              name: 'EXIF JPEG',
              mime: 'image/jpeg',
              base64: jpeg.toString('base64'),
            },
            {
              name: 'WebP',
              mime: 'image/webp',
              base64: webp.toString('base64'),
            },
          ],
        )
        assert.deepEqual(
          encoded.map((item) => [item.width, item.height]),
          [
            [1600, 800],
            [800, 1600],
            [640, 480],
            [800, 1600],
          ],
        )
        assert.ok(
          encoded.every(
            (item) => item.mime === 'image/webp' && item.size <= 400 * 1024,
          ),
        )
        report.push({ encoding: encoded })
      }
      await page.getByLabel('Choose a vehicle photo').setInputFiles({
        name: 'fictional.png',
        mimeType: 'image/png',
        buffer: png,
      })
      await page
        .getByAltText('Preview of new photo for Fictional Photo smoke')
        .waitFor()
      assert.equal(
        await page
          .getByAltText('Preview of new photo for Fictional Photo smoke')
          .evaluate((image) => image.complete && image.naturalWidth === 1600),
        true,
      )
      await fits('preview')
      await page
        .getByRole('button', { name: 'Save photo', exact: true })
        .click()
      await page.getByText('Photo saved.', { exact: true }).waitFor()
      await page
        .getByRole('button', { name: 'Replace photo', exact: true })
        .waitFor()
      assert.equal(
        await page
          .getByAltText('Photo of Fictional Photo smoke')
          .evaluate((image) => image.complete && image.naturalWidth === 1600),
        true,
      )
      await fits('uploaded')
      await page.getByLabel('Choose a vehicle photo').setInputFiles({
        name: 'fictional.jpg',
        mimeType: 'image/jpeg',
        buffer: jpeg,
      })
      await page
        .getByRole('button', { name: 'Save photo', exact: true })
        .click()
      await page.getByText('Photo saved.', { exact: true }).waitFor()
      await page
        .getByRole('button', { name: 'Replace photo', exact: true })
        .waitFor()
      await fits('replacement')
      await page.waitForFunction(() => {
        const image = document.querySelector('.vehicle-photo-frame img')
        return (
          image?.complete &&
          image.naturalWidth === 800 &&
          image.naturalHeight === 1600
        )
      })
      const frame = await page.locator('.vehicle-photo-frame').boundingBox()
      assert.ok(
        Math.abs(frame.height - (frame.width * 3) / 4) < 2,
        `${width}px portrait image must keep the 4:3 frame; got ${frame.width}x${frame.height}`,
      )
      assert.equal(
        await page
          .locator('.vehicle-photo-frame img')
          .evaluate((image) => getComputedStyle(image).objectFit),
        'contain',
      )
      const removeContrast = await page
        .getByRole('button', { name: 'Remove photo', exact: true })
        .evaluate((button) => {
          const style = getComputedStyle(button)
          const luminance = (color) => {
            const channels = color
              .match(/[\d.]+/g)
              .slice(0, 3)
              .map(Number)
            const linear = channels.map((value) => {
              const channel = value / 255
              return channel <= 0.04045
                ? channel / 12.92
                : ((channel + 0.055) / 1.055) ** 2.4
            })
            return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722
          }
          const levels = [
            luminance(style.color),
            luminance(style.backgroundColor),
          ].sort((a, b) => a - b)
          return (levels[1] + 0.05) / (levels[0] + 0.05)
        })
      assert.ok(
        removeContrast >= 4.5,
        `${theme} photo removal text contrast must be at least 4.5:1; got ${removeContrast.toFixed(2)}`,
      )
      assert.equal(state.queue.length, 1)
      assert.equal((await photos.cleanup()).removed, 1)
      assert.equal(state.objects.size, 1)
      if ([320, 1280].includes(width))
        await page.screenshot({
          path: `${root}/${width}-${theme}.png`,
          fullPage: true,
        })
      await page
        .getByRole('button', { name: 'Remove photo', exact: true })
        .click()
      await fits('removal confirmation')
      await page
        .getByRole('button', { name: 'Yes, remove photo', exact: true })
        .click()
      await page.getByText('Photo removed.', { exact: true }).waitFor()
      await page
        .getByRole('button', { name: 'Add photo', exact: true })
        .waitFor()
      assert.equal((await photos.cleanup()).removed, 1)
      assert.equal(state.objects.size, 0)
      if (width === 1280 && theme === 'dark') {
        await page.getByLabel('Choose a vehicle photo').setInputFiles({
          name: 'again.webp',
          mimeType: 'image/webp',
          buffer: webp,
        })
        await page
          .getByRole('button', { name: 'Save photo', exact: true })
          .click()
        await page
          .getByRole('button', { name: 'Replace photo', exact: true })
          .waitFor()
        state.denied = true
        await page
          .getByRole('button', { name: 'Remove photo', exact: true })
          .click()
        await page
          .getByRole('button', { name: 'Yes, remove photo', exact: true })
          .click()
        await page
          .getByText('This vehicle is unavailable or you do not have access.', {
            exact: true,
          })
          .waitFor()
        assert.equal(
          await page
            .getByRole('region', { name: 'Vehicle photo', exact: true })
            .count(),
          0,
        )
        assert.equal(
          await page
            .getByRole('heading', { name: 'Vehicle overview', exact: true })
            .count(),
          0,
        )
      }
      assert.deepEqual(errors, [])
      report.push({
        width,
        theme,
        preview: true,
        upload: true,
        replacement: true,
        removal: true,
        overflow: false,
        keyboard: true,
        removeContrast,
      })
      await page.close()
    }
  await writeFile(
    `${root}/${layoutOnly ? 'layout-report' : 'report'}.json`,
    JSON.stringify(
      {
        browser: await browser.version(),
        scope:
          'Real browser/client/HTTP/Sharp; fictional Firebase, mapping, repository and object-store ports',
        report,
      },
      null,
      2,
    ),
  )
  if (!layoutOnly)
    console.log(
      'PASS real browser encoding: JPEG/PNG/WebP, EXIF orientation, HTML fallback, 1600px bounds, 10 MiB rejection',
    )
  console.log(
    layoutOnly
      ? 'PASS portrait frame and photo-removal contrast regressions at 320/1280px, light/dark, with upload/replacement/deletion and keyboard controls'
      : 'PASS actual Vehicle Details + HTTP/Sharp upload/replace/delete/preview/cleanup: 320/375/768/1280px light and dark, 4:3 portrait frame, no overflow, keyboard controls, lost-access concealment',
  )
  console.log('Fixture screenshots and report: .tmp/task8-smoke (ignored)')
} catch (error) {
  console.error('FAIL Task 8 isolated browser smoke:', error.message)
  process.exitCode = 1
} finally {
  if (browser) await browser.close()
  if (vite) await vite.close()
  http.closeAllConnections()
  await new Promise((resolve) => http.close(resolve))
}
