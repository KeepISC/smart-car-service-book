import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import pg from 'pg'

if (
  process.env.SCSB_DISPOSABLE_DATABASE_TEST !== 'true' ||
  !['localhost', '127.0.0.1'].includes(process.env.PGHOST) ||
  process.env.PGDATABASE !== 'maintenance_test' ||
  process.env.PGUSER !== 'postgres'
)
  throw new Error(
    'Photo races require fictional data in disposable local PostgreSQL',
  )

const pool = new pg.Pool({ max: 8, statement_timeout: 10000 })
const admin = await pool.connect()
const owner = randomUUID()
const nextOwner = randomUUID()
const vehicleId = randomUUID()
const uid = `fictional-photo-race-${owner}`
let previousProject
const claims = JSON.stringify({
  iss: 'https://securetoken.google.com/fictional-project',
  aud: 'fictional-project',
  sub: uid,
  role: 'authenticated',
  email_verified: true,
  app_owner_id: owner,
})
async function asOwner(action) {
  const client = await pool.connect()
  try {
    await client.query('begin')
    await client.query("select set_config('request.jwt.claims', $1, true)", [
      claims,
    ])
    await client.query('set local role authenticated')
    const result = await action(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
}
try {
  assert.equal(
    Math.floor(
      Number(
        (await admin.query('show server_version_num')).rows[0]
          .server_version_num,
      ) / 10000,
    ),
    17,
  )
  previousProject = (
    await admin.query(
      'select project_id from app_private.firebase_config where singleton',
    )
  ).rows[0].project_id
  await admin.query(
    "update app_private.firebase_config set project_id = 'fictional-project' where singleton",
  )
  await admin.query('insert into app_private.app_users(id) values ($1), ($2)', [
    owner,
    nextOwner,
  ])
  await admin.query(
    'insert into app_private.firebase_identities(firebase_uid, owner_id) values ($1, $2)',
    [uid, owner],
  )
  await admin.query(
    'insert into app_private.firebase_provisioning_approvals(firebase_uid) values ($1)',
    [uid],
  )
  await admin.query(
    "insert into public.vehicles(id, owner_id, type, make, model, year, engine, mileage) values ($1,$2,'car','Fictional','Photo race',2020,'Example',1000)",
    [vehicleId, owner],
  )
  const attempts = await Promise.allSettled(
    Array.from({ length: 6 }, () =>
      asOwner((client) =>
        client.query('select public.reserve_vehicle_photo_upload($1) path', [
          vehicleId,
        ]),
      ),
    ),
  )
  assert.equal(
    attempts.filter((result) => result.status === 'fulfilled').length,
    5,
  )
  assert.equal(
    attempts.find((result) => result.status === 'rejected').reason.code,
    '53400',
  )
  console.log('PASS six concurrent reservations enforce the five-pending limit')

  const path = attempts.find((result) => result.status === 'fulfilled').value
    .rows[0].path
  await admin.query(
    'insert into storage.objects(bucket_id,name,metadata) values (\'vehicle-photos\',$1,\'{"size":1000,"mimetype":"image/webp"}\')',
    [path],
  )
  // Begin before expiry; SQL transaction-start now() must not allow a late commit.
  await asOwner(async (client) => {
    await admin.query(
      "update app_private.vehicle_photo_objects set not_before = clock_timestamp() - interval '1 second' where object_path=$1",
      [path],
    )
    const claimed = await admin.query(
      'select * from public.claim_vehicle_photo_cleanup(100)',
    )
    assert.ok(claimed.rows.some((row) => row.object_path === path))
    await assert.rejects(
      client.query('select public.commit_vehicle_photo($1,$2)', [
        vehicleId,
        path,
      ]),
      { code: '42501' },
    )
    await client.query('rollback')
  })
  console.log(
    'PASS expired leased reservations reject commits from older transactions',
  )

  const activePath = attempts.filter(
    (result) => result.status === 'fulfilled',
  )[1].value.rows[0].path
  await admin.query(
    'insert into storage.objects(bucket_id,name,metadata) values (\'vehicle-photos\',$1,\'{"size":1000,"mimetype":"image/webp"}\')',
    [activePath],
  )
  await asOwner((client) =>
    client.query('select public.commit_vehicle_photo($1,$2)', [
      vehicleId,
      activePath,
    ]),
  )
  const manifestSql = await readFile(
    'docs/vehicle-photo-backup-metadata.sql',
    'utf8',
  )
  const manifest = (await admin.query(manifestSql)).rows[0].photo_manifest
  const reference = manifest.references.find(
    (photo) => photo.vehicle_id === vehicleId,
  )
  assert.equal(reference.snapshot_owner_id, owner)
  assert.equal(reference.object_path, activePath)
  assert.equal(reference.storage_present, true)
  assert.equal(reference.byte_size, 1000)
  assert.equal(reference.storage_metadata.mimetype, 'image/webp')
  assert.equal(manifest.bucket.public, false)
  assert.equal(manifest.storage_policies.length, 5)
  assert.ok(
    manifest.pending_objects.some((row) => row.vehicle_id === vehicleId),
  )
  assert.ok(manifest.storage_objects.some((row) => row.name === activePath))
  await admin.query('begin')
  await admin.query('delete from storage.objects where name=$1', [activePath])
  const incomplete = (await admin.query(manifestSql)).rows[0].photo_manifest
  assert.equal(
    incomplete.references.find((photo) => photo.vehicle_id === vehicleId)
      .storage_present,
    false,
  )
  await admin.query('rollback')
  console.log(
    'PASS photo backup manifest captures owners/references/Storage settings and flags missing binaries',
  )

  const remaining = attempts.filter(
    (result) => result.status === 'fulfilled',
  )[2].value.rows[0].path
  await admin.query(
    'insert into storage.objects(bucket_id,name,metadata) values (\'vehicle-photos\',$1,\'{"size":1000,"mimetype":"image/webp"}\')',
    [remaining],
  )
  // Hold the vehicle lock while the upload commit starts, then transfer ownership.
  await admin.query('begin')
  await admin.query('select id from public.vehicles where id=$1 for update', [
    vehicleId,
  ])
  let commitClient
  const waiting = asOwner(async (client) => {
    commitClient = client
    return client.query('select public.commit_vehicle_photo($1,$2)', [
      vehicleId,
      remaining,
    ])
  }).then(
    () => ({ succeeded: true }),
    (error) => ({ code: error.code }),
  )
  const deadline = Date.now() + 5000
  let locked = false
  while (Date.now() < deadline) {
    if (commitClient) {
      const row = (
        await admin.query(
          'select wait_event_type from pg_stat_activity where pid=$1',
          [commitClient.processID],
        )
      ).rows[0]
      if (row?.wait_event_type === 'Lock') {
        locked = true
        break
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.ok(locked, 'Upload commit must wait behind vehicle transfer lock')
  await admin.query('update public.vehicles set owner_id=$1 where id=$2', [
    nextOwner,
    vehicleId,
  ])
  await admin.query('commit')
  assert.deepEqual(await waiting, { code: '42501' })
  assert.equal(
    (
      await admin.query(
        'select kind from app_private.vehicle_photo_objects where object_path=$1',
        [activePath],
      )
    ).rows[0].kind,
    'cleanup',
  )
  assert.equal(
    (
      await admin.query(
        'select count(*)::int count from public.vehicle_photos where vehicle_id=$1',
        [vehicleId],
      )
    ).rows[0].count,
    0,
  )
  console.log(
    'PASS concurrent transfer invalidates prior-owner uploads and leaves no inherited photo',
  )
} finally {
  await admin.query('rollback')
  await admin.query('delete from public.vehicles where id=$1', [vehicleId])
  await admin.query(
    'delete from storage.objects where bucket_id=$1 and name like $2',
    ['vehicle-photos', `${vehicleId}/%`],
  )
  await admin.query(
    'delete from app_private.vehicle_photo_objects where vehicle_id=$1',
    [vehicleId],
  )
  await admin.query(
    'delete from app_private.firebase_provisioning_approvals where firebase_uid=$1',
    [uid],
  )
  await admin.query(
    'delete from app_private.app_users where id=any($1::uuid[])',
    [[owner, nextOwner]],
  )
  if (previousProject !== undefined)
    await admin.query(
      'update app_private.firebase_config set project_id=$1 where singleton',
      [previousProject],
    )
  admin.release()
  await pool.end()
}
