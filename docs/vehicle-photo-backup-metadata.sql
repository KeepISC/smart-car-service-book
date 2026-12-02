-- Read-only companion manifest, after migration 202610150001, in the exported backup
-- snapshot. Output contains private paths/owner IDs: store OUTSIDE the repository.
-- Binary object hashes must be added by the Storage export; SQL cannot prove byte recovery.
select jsonb_build_object(
  'bucket', (select jsonb_build_object('id', id, 'name', name, 'public', public,
    'file_size_limit', file_size_limit, 'allowed_mime_types', allowed_mime_types)
    from storage.buckets where id = 'vehicle-photos'),
  'storage_policies', (select jsonb_agg(to_jsonb(p) order by policyname)
    from pg_policies p where schemaname = 'storage' and tablename = 'objects'
      and policyname like 'vehicle_photos_%'),
  'references', coalesce((select jsonb_agg(jsonb_build_object(
    'vehicle_id', p.vehicle_id, 'snapshot_owner_id', v.owner_id, 'object_path', p.object_path,
    'content_type', p.content_type, 'byte_size', p.byte_size,
    'created_at', p.created_at, 'updated_at', p.updated_at,
    'storage_metadata', o.metadata, 'storage_created_at', o.created_at,
    'storage_present', o.id is not null) order by p.vehicle_id)
    from public.vehicle_photos p join public.vehicles v on v.id = p.vehicle_id
    left join storage.objects o on o.bucket_id = 'vehicle-photos' and o.name = p.object_path), '[]'::jsonb),
  'pending_objects', coalesce((select jsonb_agg(to_jsonb(q) order by object_path)
    from app_private.vehicle_photo_objects q), '[]'::jsonb),
  'storage_objects', coalesce((select jsonb_agg(jsonb_build_object('name', name,
    'metadata', metadata, 'created_at', created_at) order by name)
    from storage.objects where bucket_id = 'vehicle-photos'), '[]'::jsonb)
) as photo_manifest;
