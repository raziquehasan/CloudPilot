-- Dedicated Alerts authorization locking.
-- Execute only through an approved database administrator.
-- Function ownership must remain with a trusted database role.

BEGIN;

CREATE ROLE cloudpilot_alerts_lock_owner
    NOLOGIN
    NOSUPERUSER
    NOCREATEDB
    NOCREATEROLE
    NOINHERIT
    NOREPLICATION
    NOBYPASSRLS;

GRANT USAGE ON SCHEMA public
TO cloudpilot_alerts_lock_owner;

GRANT SELECT (
    id, "userId", "activeWorkspaceId",
    "revokedAt", "expiresAt"
) ON public.sessions
TO cloudpilot_alerts_lock_owner;

GRANT UPDATE (id)
ON public.sessions
TO cloudpilot_alerts_lock_owner;

GRANT SELECT (
    "workspaceId", "userId", role
) ON public.workspace_members
TO cloudpilot_alerts_lock_owner;

GRANT UPDATE ("workspaceId")
ON public.workspace_members
TO cloudpilot_alerts_lock_owner;


CREATE SCHEMA cloudpilot_alerts_private;

REVOKE ALL ON SCHEMA cloudpilot_alerts_private FROM PUBLIC;

GRANT USAGE ON SCHEMA cloudpilot_alerts_private
TO cloudpilot_alerts;

CREATE FUNCTION cloudpilot_alerts_private.lock_session(
    p_session_id uuid,
    p_user_id uuid
)
RETURNS TABLE ("activeWorkspaceId" uuid)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
    SELECT s."activeWorkspaceId"
    FROM public.sessions AS s
    WHERE s.id = p_session_id
      AND s."userId" = p_user_id
      AND s."revokedAt" IS NULL
      AND s."expiresAt" >
          (clock_timestamp() AT TIME ZONE 'UTC')
    FOR SHARE OF s;
$function$;

CREATE FUNCTION cloudpilot_alerts_private.lock_membership(
    p_workspace_id uuid,
    p_user_id uuid
)
RETURNS TABLE (role text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
    SELECT m.role::text
    FROM public.workspace_members AS m
    WHERE m."workspaceId" = p_workspace_id
      AND m."userId" = p_user_id
    FOR SHARE OF m;
$function$;

REVOKE ALL ON FUNCTION
    cloudpilot_alerts_private.lock_session(uuid, uuid)
FROM PUBLIC;

REVOKE ALL ON FUNCTION
    cloudpilot_alerts_private.lock_membership(uuid, uuid)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
    cloudpilot_alerts_private.lock_session(uuid, uuid)
TO cloudpilot_alerts;

GRANT EXECUTE ON FUNCTION
    cloudpilot_alerts_private.lock_membership(uuid, uuid)
TO cloudpilot_alerts;


GRANT USAGE, CREATE ON SCHEMA cloudpilot_alerts_private
TO cloudpilot_alerts_lock_owner;

ALTER FUNCTION
    cloudpilot_alerts_private.lock_session(uuid, uuid)
OWNER TO cloudpilot_alerts_lock_owner;

ALTER FUNCTION
    cloudpilot_alerts_private.lock_membership(uuid, uuid)
OWNER TO cloudpilot_alerts_lock_owner;

REVOKE CREATE ON SCHEMA cloudpilot_alerts_private
FROM cloudpilot_alerts_lock_owner;

COMMIT;
