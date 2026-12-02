-- Legacy Supabase session hardening for public.current_app_owner().
--  * Pins the accepted legacy issuer to this project's Supabase Auth issuer
--    (project ref ttwlscydylnaogawmgce, see docs/local-provisioning.md) instead of
--    any 20-letter *.supabase.co project.
--  * Adds app_private.firebase_config.legacy_sessions_allowed (default true keeps
--    current production behaviour). Turn legacy sessions off after mapping users:
--      update app_private.firebase_config set legacy_sessions_allowed = false where singleton;
--  * A legacy session is refused when the owner has a DISABLED Firebase approval,
--    either as an explicit legacy mapping (existing_owner_id) or through the
--    owner's provisioned Firebase identity, so disabling a mapping also ends the
--    owner's legacy session.
-- Firebase-token behaviour is unchanged. Signature, SECURITY DEFINER, STABLE,
-- search_path and grants are unchanged.
--
-- Rollback (manual):
--   begin;
--   -- re-run the original CREATE OR REPLACE body of public.current_app_owner()
--   -- from 202610110002_firebase_identity.sql (lines 88-116), then:
--   alter table app_private.firebase_config drop column if exists legacy_sessions_allowed;
--   commit;
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table app_private.firebase_config
  add column if not exists legacy_sessions_allowed boolean not null default true;

create or replace function public.current_app_owner() returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare
  claims jsonb := auth.jwt();
  project text;
  legacy_allowed boolean;
  result uuid;
begin
  select f.project_id, f.legacy_sessions_allowed into project, legacy_allowed
    from app_private.firebase_config f where f.singleton;
  if project is not null
    and claims ->> 'iss' = 'https://securetoken.google.com/' || project
    and claims ->> 'aud' = project
    and claims ->> 'role' = 'authenticated'
    and claims ->> 'email_verified' = 'true' then
    select i.owner_id into result from app_private.firebase_identities i
      join app_private.firebase_provisioning_approvals a using (firebase_uid)
      where i.firebase_uid = claims ->> 'sub' and i.owner_id::text = claims ->> 'app_owner_id'
        and a.enabled;
    return result;
  end if;
  -- Coexistence with existing Supabase sessions of THIS project only; signatures are
  -- verified by the gateway. Fails closed when the flag is false or unreadable.
  -- Firebase subjects never pass through auth.uid(), which casts the subject to UUID.
  if legacy_allowed is true
    and claims ->> 'aud' = 'authenticated'
    and claims ->> 'iss' = 'https://ttwlscydylnaogawmgce.supabase.co/auth/v1'
    and claims ->> 'sub' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    result := auth.uid();
    if result is null or exists (
      select 1 from app_private.firebase_provisioning_approvals a
        left join app_private.firebase_identities i on i.firebase_uid = a.firebase_uid
      where not a.enabled and (a.existing_owner_id = result or i.owner_id = result)
    ) then
      return null;
    end if;
    return result;
  end if;
  return null;
end;
$$;
revoke all on function public.current_app_owner() from public, anon;
grant execute on function public.current_app_owner() to authenticated;
commit;
