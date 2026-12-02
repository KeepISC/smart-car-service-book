# Vehicle photo storage (Tasks 8.1 / 8.1B / 8.2)

Private photo backend and the Vehicle Details photo panel. Browser preparation saves
bandwidth; server validation and ownership checks remain authoritative.

## Design

- Private `vehicle-photos` bucket: 10 MiB limit, stored MIME `image/webp` only.
- `public.vehicle_photos` holds one reference per vehicle. Ownership follows
  `vehicles.owner_id`; clients cannot choose owner IDs or Storage paths.
- Uploads accept JPEG, PNG or WebP. The server caps streams at 10 MiB, compares
  MIME with file signatures, then uses Sharp to decode and normalize to WebP within
  **1600 × 1600**, preserving aspect ratio without enlargement. EXIF/GPS metadata
  is stripped; decoding is limited to 40 million pixels and processing to ten seconds.
- Reservations issue single-use `<vehicle UUID>/<random UUID>.webp` paths.
  Reserve/commit/remove use the verified caller token and database ownership checks.
  The service role is used only for object writes and cleanup.
- Replacement atomically swaps the reference and queues the old object. Failed or
  ambiguous commits never trigger immediate deletion: a response may be lost after
  a successful commit. Durable cleanup handles unused objects.
- Storage SELECT permits only the current owner of a registered path. Restrictive
  guards protect this bucket against unrelated permissive policies. Client writes
  are denied. Storage paths and metadata are never accepted from clients.
- **Transfer removes the previous owner's photo** and invalidates reservations;
  the recipient starts without a photo. Vehicle deletion queues its photo too.

## Authenticated HTTP endpoints

The existing loopback provisioning server serves `/provision` and, when
`VEHICLE_PHOTOS_ENABLED=true`, `/vehicles/<vehicle UUID>/photo`:

| Method  | Input                                      | Result                                                            |
| ------- | ------------------------------------------ | ----------------------------------------------------------------- |
| PUT     | Raw JPEG/PNG/WebP; matching `Content-Type` | 200 JSON `{ width, height }`; creates or replaces                 |
| GET     | No body                                    | 200 JSON `{ photo: { url, expiresIn: 60 } }` or `{ photo: null }` |
| DELETE  | No body                                    | 204; removes reference and queues deletion                        |
| OPTIONS | Allowed Origin                             | Restricted CORS preflight                                         |

Every operation requires `Authorization: Bearer <Firebase ID token>` and an Origin
in `PROVISIONING_ALLOWED_ORIGINS`. Firebase Admin verifies signature, expiry,
revocation and current enabled/verified account state. The existing provisioning
function resolves the stable owner mapping; token and current custom claims must
both match it with role `authenticated`. Refresh the Firebase token after
`/provision`; photo requests never repair claims. Supabase's Firebase third-party
integration must be configured for the same project.

Errors: 401 invalid identity, 403 inaccessible vehicle or conflicting/stale claims,
400 invalid body, 413 oversized body, 415 invalid/unsupported image, 408 body timeout,
429 rate/concurrency limit, 503 backend failure. Private diagnostics are suppressed.
GET signs using a caller-scoped client and Storage RLS rechecks access. Responses
are `no-store`; existing signed URLs may remain valid for up to 60 seconds after
transfer/removal. Clients cannot select owner, filename, path or URL expiry.

Per-process limits: 120 requests/minute before identity verification, two concurrent
requests through authentication/buffering/processing, 30 operations/minute per stable
owner and five uploads/minute per owner across refreshed tokens. The database
serializes reservations and caps them at five pending uploads per vehicle.
Declared-length and chunked bodies are capped; compressed requests are denied.
Stalled bodies time out after 15 seconds; rejected connections close without draining.
Use a TLS proxy with request/body/concurrency/per-client limits. Multiple instances
need shared gateway limits; process counters reset on restart.

## Vehicle Details photo UI (Task 8.2)

Set public build flag `VITE_VEHICLE_PHOTOS_ENABLED=true` and
`VITE_VEHICLE_PHOTOS_URL` to the trusted server's origin (no path), after enabling
the backend. These settings are documented in `.env.example`; they contain no
credentials. With the flag off, Vehicle Details retains its original illustration
and makes no photo requests. Backend routes and migrations are unchanged by Task 8.2.

The Overview panel supports selection, local preview, explicit save/replacement,
confirmed removal, upload progress and retryable errors. It hides private content
on access loss; the page's Retry action rechecks vehicle access. Pending requests
are canceled and preview URLs released when leaving the panel. Failed image loads
request a fresh signed URL once, then offer manual retry instead of looping.

Browser preparation accepts JPEG, PNG and WebP up to 10 MiB, checks signatures,
honors image orientation and resizes within 1600 × 1600 without enlargement.
Canvas WebP encoding tries progressively lower quality toward a **best-effort
400 KiB** target, retaining the smallest attempt if the target is unreachable.
It never uploads an empty/non-WebP result or output over the server's size limit.
Browsers without `createImageBitmap` use an HTML image, and without OffscreenCanvas
use an HTML canvas. A browser that cannot encode WebP reports an error.

All photo requests use the existing Firebase database token helper and the actual
GET/PUT/DELETE contract above. A 404 indicates missing route/configuration, not
lost ownership. Successful PUT metadata and GET signed-URL responses are validated
so unexpected proxy pages cannot look like successful photo operations.

## Setup and cleanup

1. Apply `supabase/migrations/202610150001_vehicle_photos.sql` after its predecessors.
   This task does **not** apply it remotely.
2. Retain Firebase Admin application-default credentials, `FIREBASE_PROJECT_ID`,
   restricted `PROVISIONING_DATABASE_URL`, database TLS CA and allowed origins.
   Add server-only `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`,
   `SUPABASE_SERVICE_ROLE_KEY`. Never publish secrets or put the service key in
   `VITE_` variables. See `server/.env.example`.
3. Set `VEHICLE_PHOTOS_ENABLED=true` only after dependencies are ready. It defaults
   to disabled so provisioning can operate before rollout. Install Sharp's native
   binary for the deployment platform.
4. Keep the server running. Cleanup starts immediately and runs every minute,
   at most one batch of 100 per instance per tick. Database `SKIP LOCKED` leases
   coordinate instances; failed work retries after the ten-minute lease.
   Storage requests have a 15-second deadline. Shutdown waits for current cleanup.
5. Monitor fixed cleanup success/failure messages and queue age/count. Alert on
   absent successful ticks, sustained failures or a growing overdue backlog.
   Durable work survives downtime and drains on restart. Capacity is 100 objects
   per minute per instance; larger sustained backlogs require scaling workers.

Unused reservations expire after one hour. Each claim also discovers objects older
than two hours with no photo reference or queue entry, recovering late writes after
an expired reservation was acknowledged. Only recognized issued-path shapes in
this bucket qualify. Active photos and pending reservations are excluded;
expired/claimed reservations cannot commit. Delete through the Storage API, then
acknowledge. SQL deletion of `storage.objects` does not delete binary files:
[Storage metadata is separate from files](https://supabase.com/docs/guides/storage/schema/design).

## Backup and recovery

Database backups exclude Storage binaries ([Supabase documentation](https://supabase.com/docs/guides/platform/backups)).
Application dumps include `public.vehicle_photos` and
`app_private.vehicle_photo_objects` alongside vehicles and identity mappings.
Managed Storage remains a separate dependency.

For a new photo-capable backup, under separately authorized operational work:

1. Pause photo writes, vehicle transfer/deletion and cleanup during export.
   Export the application database snapshot through the existing private backup
   process. Capture [application catalog metadata](application-backup-metadata.sql)
   and [the photo manifest](vehicle-photo-backup-metadata.sql) in that same snapshot.
   Record project, migration ledger, archive SHA-256 and snapshot identifier.
2. Export every referenced binary using an authorized Storage API/S3 download,
   retaining bucket/path. Add SHA-256, exact byte size, MIME and snapshot owner for
   each file to the private manifest. Missing referenced objects mean an incomplete
   backup. The SQL manifest also records bucket settings, photo policies, pending
   work and Storage inventory. Pending/cleanup binaries need not be restored.
3. Keep archives, manifests and binaries together outside the repository,
   encrypted and access restricted. Verify hashes, then resume paused processes.
   A database snapshot cannot freeze binary deletion, hence the export pause.

Restore into an isolated target first. Bootstrap compatible managed Storage before
restoring application functions that reference it. Recreate the private bucket and
its Storage policies from captured definitions without reapplying an already
restored application migration. Restoring managed Storage table rows does not
replace uploading binaries through the Storage API.

Keep photo endpoints and cleanup disabled during recovery. Upload exact saved WebP
bytes to their original paths with `upsert:false`; do not normalize again. Verify
hashes, MIME, sizes and every reference. Reset restored cleanup leases before
starting workers and reconcile queues against active references. Recover missing
binaries from another validated archive or explicitly remove only their references
through the reviewed recovery procedure before reopening access.

Compare each photo's **snapshot owner** with the restored vehicle owner and
reconcile transfers/deletions since backup. Never attach a previous owner's photo
to a new owner during selective restoration or replay of later changes. Reapply
transfer removal rules before enabling reads. Validate owner RLS, foreign-owner
denials, replacement/deletion and cleanup in isolation; authorize production
recovery separately. Historical Task 5/6 archives predate this feature.

## Verification boundaries

Focused tests cover Firebase/stable mapping, HTTP limits, signatures and Sharp,
caller-scoped adapters, ambiguous commit outcomes, cleanup retries, SQL policies,
transfer/expiry and concurrent reservations on disposable PostgreSQL 17.10.
The Storage fixture uses compatible nullable columns, timestamps, JSON metadata,
broad client grants and RLS from [Supabase's tenant schema](https://github.com/supabase/storage/tree/master/migrations/tenant).
It checks SQL isolation even alongside a broad unrelated Storage policy.

Task 8.2 focused tests cover browser adapter calls/fallbacks, preparation, authenticated
service requests, preview/upload/replacement/removal, cleanup, errors and Vehicle
Details integration. Unit tests mock browser APIs; the final isolated Edge smoke
also exercises real canvas encoding, the actual photo client/HTTP/Sharp pipeline,
and Vehicle Details rendering with fictional Firebase/database/Storage ports.

### Consolidated local verification — 2026-10-15

- **PASS:** full application suite, 612 tests in 60 files; full ESLint; TypeScript and
  production build; full Prettier check; publication-candidate secret scan.
- **PASS:** Task 8 SQL security/policies and three concurrency checks on disposable
  PostgreSQL 17.10, using a compatible Storage schema and non-superuser photo-function
  definer. The photo backup manifest captures references, snapshot owners and Storage
  configuration, and detects missing Storage metadata. No historical SQL audits ran.
- **PASS:** Edge 155 real JPEG/PNG/WebP conversion, EXIF orientation, HTML image/canvas
  fallback, 1600px bounds and rejection above 10 MiB. UI smoke covers preview,
  authenticated upload/replacement/removal, cleanup, lost-access concealment and
  keyboard controls at 320/375/768/1280px in light/dark themes without horizontal overflow.
- **Fixed:** portrait image intrinsic sizing could stretch the photo frame and the
  adjacent overview. Images now sit inside the fixed 4:3 frame with `object-fit: contain`.
  Photo removal text also inherited insufficient dark-theme contrast (3.29:1);
  the scoped photo-control override raises it to 9.17:1. Focused browser regressions
  cover frame geometry and at least 4.5:1 removal-text contrast at 320px and 1280px,
  in light/dark themes. Full application checks above ran once before these CSS fixes;
  affected browser, lint and formatting checks are rerun for the fixes only.
- **Non-blocking build warning:** the main JavaScript chunk exceeds 500 kB. No
  unrelated bundle refactoring was performed.

The reproducible browser check is `node scripts/test-vehicle-photo-browser.mjs`;
`--layout-only` runs focused portrait/contrast regressions. It requires Playwright tooling
(`SCSB_PLAYWRIGHT_MODULE` is an absolute path to its `index.mjs`; the default uses
existing ignored `.tmp/browser-tools`) and an installed browser
(`SCSB_BROWSER_EXECUTABLE`; defaults to Edge on Windows or Playwright Chromium).
It uses isolated headless pages and loopback fixtures, blocks external requests,
and writes fictional screenshots/reports only to ignored `.tmp/task8-smoke`.
It does not use a signed-in browser profile, production records or hosted Storage.

This does not run the actual Storage HTTP service or prove binary backup recovery.
Verify Firebase integration, real signing/uploads/deletes and a binary restore on
an isolated Supabase stack before release. No remote migration or deployment has
been performed by these implementation tasks.

### Adjusted Task 8 hosted acceptance recovery check

The bounded hosted acceptance may export the first synthetic photo from the
existing fictional vehicle to a private backup directory, then restore the exact
saved bytes into a separate isolated local directory. Before any hosted mutation,
verify both resolved destinations are outside the repository, distinct and not
linked or redirected into each other; verify restricted permissions and read/write
access. Retain the existing backups and do not reuse historical recovery folders.

Download the actual committed WebP through the Storage API, retaining its issued
bucket/path, snapshot owner, MIME, byte size and SHA-256 in the private manifest.
Restore from the saved export without downloading again or re-encoding. Read both
files back, compare their SHA-256 hashes and byte sizes with the downloaded object,
and fully decode the recovered WebP with Sharp to verify its dimensions and image
integrity. Keep the original two-upload/one-removal limit and owner/cross-owner
checks, and verify normal cleanup removes only the two issued hosted test paths.
Stop on unexpected failures, uncertain writes or incomplete cleanup.

This check proves recovery of the synthetic Storage binary to local files only.
It does not prove restoration into another Supabase project, restored database
references, Storage policies, signing or ownership isolation on a recovery target.
The broader isolated Supabase recovery verification above remains unverified by
this adjusted check. This procedure description does not record a test pass.
