-- Disposable PostgreSQL CI database only. Never run against a Supabase project.
-- Minimal auth schema lets PostgreSQL execute the real migrations and RLS tests.
create role anon nologin;
create role authenticated nologin;
create schema auth;
grant usage on schema auth to anon, authenticated;
create table auth.users (
  id uuid primary key,
  aud text,
  role text,
  email text
);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;
create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
$$;
create role service_role nologin bypassrls;
-- Compatible subset of Supabase Storage tenant schema (0002 and bucket-limit migrations).
-- Keep nullable columns, metadata, timestamps, RLS and broad API role grants realistic:
-- write denials must be proven by policies, not hidden by missing table privileges.
-- https://github.com/supabase/storage/tree/master/migrations/tenant
create schema storage;
grant usage on schema storage to anon, authenticated, service_role;
create table storage.buckets (
  id text primary key,
  name text not null,
  owner uuid,
  owner_id text,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  public boolean not null default false,
  file_size_limit bigint,
  allowed_mime_types text[]
);
create table storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets(id),
  name text,
  owner uuid,
  owner_id text,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  last_accessed_at timestamptz default now(),
  version text,
  metadata jsonb,
  user_metadata jsonb,
  unique (bucket_id, name)
);
alter table storage.objects enable row level security;
alter table storage.buckets enable row level security;
grant all on storage.objects, storage.buckets to anon, authenticated, service_role;
-- Mirror Supabase's default API-role privileges on schema public, so a migration that
-- forgets to REVOKE fails CI exactly as it would expose data on Supabase. Supabase runs
-- the equivalent for the postgres (and supabase_admin) roles in its initial schema:
-- https://github.com/supabase/postgres/blob/develop/migrations/db/init-scripts/00000000000000-initial-schema.sql
-- Defaults apply to objects created by the role that runs this file, which must be the
-- same role that applies the migrations (postgres in CI).
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
