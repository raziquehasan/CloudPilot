-- Dedicated Alerts database permissions.
-- Requires a separately provisioned cloudpilot_alerts role.
-- Apply only after database identity and privilege review.

BEGIN;

GRANT USAGE ON SCHEMA public TO cloudpilot_alerts;

GRANT SELECT (
    id, "userId", "tokenHash", "csrfHash",
    "activeWorkspaceId", "expiresAt", "revokedAt"
) ON public.sessions TO cloudpilot_alerts;

GRANT SELECT (
    "workspaceId", "userId", role
) ON public.workspace_members TO cloudpilot_alerts;

GRANT SELECT (
    id, "workspaceId"
) ON public.projects TO cloudpilot_alerts;

GRANT SELECT (
    id, "workspaceId", "projectId"
) ON public.deployments TO cloudpilot_alerts;

GRANT SELECT (
    id, name, description, category, scope,
    "workspaceId", "projectId", severity,
    unit, threshold, comparison, "thresholdUnit",
    "recoveryThreshold", "windowSeconds",
    "requiredObservations", "recoveryObservations",
    enabled, "createdAt"
) ON public.alert_rules TO cloudpilot_alerts;

GRANT SELECT (
    id, scope, severity, state, "workspaceId",
    "projectId", "deploymentId", "runtimeInstanceId",
    "runtimeGeneration", "firstObservedAt",
    "lastObservedAt", "occurrenceCount",
    "acknowledgedAt", "acknowledgedBy", "resolvedAt",
    "createdAt", "resolutionReason",
    "latestValue", "latestUnit", "ruleId"
) ON public.alert_incidents TO cloudpilot_alerts;

GRANT UPDATE (
    state, "acknowledgedAt", "acknowledgedBy", "updatedAt"
) ON public.alert_incidents TO cloudpilot_alerts;

GRANT SELECT (
    id, "incidentId", type, "actorId", "createdAt"
) ON public.alert_events TO cloudpilot_alerts;

GRANT INSERT (
    "incidentId", type, "actorId", "createdAt"
) ON public.alert_events TO cloudpilot_alerts;

-- Session and membership row-lock privileges intentionally
-- deferred pending a safe locking authorization design.

COMMIT;
