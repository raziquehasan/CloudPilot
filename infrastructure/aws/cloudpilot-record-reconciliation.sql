-- Run through the reviewed operator procedure. Returns one aggregate JSON object.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '8s';
SET LOCAL lock_timeout = '1s';
SET LOCAL idle_in_transaction_session_timeout = '5s';
SET LOCAL row_security = off;
SET LOCAL search_path = pg_catalog;

WITH
deployment_children AS (
    SELECT "workspaceId", "projectId", "deploymentId" FROM public.deployment_builds
    UNION ALL SELECT "workspaceId", "projectId", "deploymentId" FROM public.deployment_runtime_instances
    UNION ALL SELECT "workspaceId", "projectId", "deploymentId" FROM public.deployment_source_preparations
    UNION ALL SELECT "workspaceId", "projectId", "deploymentId" FROM public.deployment_outbox_events
    UNION ALL SELECT "workspaceId", "projectId", "deploymentId" FROM public.deployment_log_notification_outbox
),
health_children AS (
    SELECT "workspaceId", "projectId", "deploymentId", "runtimeInstanceId", generation
    FROM public.deployment_recovery_attempts
    UNION ALL
    SELECT "workspaceId", "projectId", "deploymentId", "runtimeInstanceId", generation
    FROM public.deployment_health_checks
),
leases AS (
    SELECT 'deployments' AS kind, "executionLeaseToken" AS token, "executionLeaseExpiresAt" AS expires,
           false AS owner_present, false AS requires_owner FROM public.deployments
    UNION ALL SELECT 'builds', "executionLeaseToken", "executionLeaseExpiresAt", false, false FROM public.deployment_builds
    UNION ALL SELECT 'runtimes', "executionLeaseToken", "executionLeaseExpiresAt", false, false FROM public.deployment_runtime_instances
    UNION ALL SELECT 'outbox', "leaseToken", "leaseExpiresAt", false, false FROM public.deployment_outbox_events
    UNION ALL SELECT 'log_outbox', "leaseToken", "leaseExpiresAt", false, false FROM public.deployment_log_notification_outbox
    UNION ALL SELECT 'recovery', "leaseToken", "leaseExpiresAt", "leaseOwnerId" IS NOT NULL, true FROM public.deployment_recovery_attempts
    UNION ALL SELECT 'health', "leaseToken", "leaseExpiresAt", "leaseOwnerId" IS NOT NULL, true FROM public.deployment_health_states
),
lease_counts AS (
    SELECT kind,
           count(*) FILTER (WHERE token IS NOT NULL OR expires IS NOT NULL OR owner_present) AS residual,
           count(*) FILTER (WHERE expires > (transaction_timestamp() AT TIME ZONE 'UTC')) AS unexpired,
           count(*) FILTER (WHERE expires <= (transaction_timestamp() AT TIME ZONE 'UTC')) AS expired,
           count(*) FILTER (WHERE (token IS NULL) <> (expires IS NULL)
                             OR (requires_owner AND owner_present <> (token IS NOT NULL))) AS incomplete
    FROM leases GROUP BY kind
),
outbox AS (
    SELECT status, "publishedAt", "leaseToken", "leaseExpiresAt" FROM public.deployment_outbox_events
    UNION ALL
    SELECT status, "publishedAt", "leaseToken", "leaseExpiresAt" FROM public.deployment_log_notification_outbox
),
log_ranges AS (
    SELECT n.*,
           max("toSequence") OVER (
             PARTITION BY "workspaceId", "projectId", "deploymentId"
             ORDER BY "fromSequence", "toSequence", id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
           ) AS preceding_end
    FROM public.deployment_log_notification_outbox n
),
findings AS (
    SELECT 'deployment_project_missing' AS finding, count(*) AS affected
    FROM public.deployments d
    WHERE NOT EXISTS (SELECT 1 FROM public.projects p WHERE (p."workspaceId", p.id) = (d."workspaceId", d."projectId"))
    UNION ALL
    SELECT 'deployment_lineage_invalid', count(*) FROM public.deployments d
    WHERE d.id IN (d."rollbackOfId", d."previousDeploymentId") OR EXISTS (
      SELECT 1 FROM (VALUES (d."rollbackOfId"), (d."previousDeploymentId")) AS edge(parent_id)
      WHERE parent_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.deployments p
        WHERE (p."workspaceId", p."projectId", p.id) = (d."workspaceId", d."projectId", parent_id)))
    UNION ALL
    SELECT 'child_deployment_scope_missing', count(*) FROM deployment_children c
    WHERE NOT EXISTS (SELECT 1 FROM public.deployments d
      WHERE (d."workspaceId", d."projectId", d.id) = (c."workspaceId", c."projectId", c."deploymentId"))
    UNION ALL
    SELECT 'build_source_scope_or_commit_mismatch', count(*) FROM public.deployment_builds b
    WHERE NOT EXISTS (SELECT 1 FROM public.deployment_source_preparations s
      WHERE (s."workspaceId", s."projectId", s."deploymentId", s.id, s."resolvedCommitSha")
          = (b."workspaceId", b."projectId", b."deploymentId", b."sourcePreparationId", b."resolvedCommitSha"))
    UNION ALL
    SELECT 'source_deployment_commit_mismatch', count(*)
    FROM public.deployment_source_preparations s JOIN public.deployments d
      ON (d."workspaceId", d."projectId", d.id) = (s."workspaceId", s."projectId", s."deploymentId")
    WHERE d."commitSha" IS NOT NULL AND d."commitSha" <> s."resolvedCommitSha"
    UNION ALL
    SELECT 'runtime_build_scope_missing', count(*) FROM public.deployment_runtime_instances r
    WHERE NOT EXISTS (SELECT 1 FROM public.deployment_builds b
      WHERE (b."workspaceId", b."projectId", b."deploymentId", b.id) = (r."workspaceId", r."projectId", r."deploymentId", r."buildId"))
    UNION ALL
    SELECT 'health_runtime_scope_missing', count(*) FROM public.deployment_health_states h
    WHERE NOT EXISTS (SELECT 1 FROM public.deployment_runtime_instances r
      WHERE (r."workspaceId", r."projectId", r."deploymentId", r.id) = (h."workspaceId", h."projectId", h."deploymentId", h."runtimeInstanceId"))
    UNION ALL
    SELECT 'health_child_generation_missing', count(*) FROM health_children c
    WHERE NOT EXISTS (SELECT 1 FROM public.deployment_health_states h
      WHERE (h."workspaceId", h."projectId", h."deploymentId", h."runtimeInstanceId", h.generation)
          = (c."workspaceId", c."projectId", c."deploymentId", c."runtimeInstanceId", c.generation))
    UNION ALL
    SELECT 'deployment_outbox_missing_or_job_mismatch', count(*) FROM public.deployments d
    WHERE d."queueJobId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.deployment_outbox_events o
      WHERE (o."workspaceId", o."projectId", o."deploymentId", o."jobId") =
            (d."workspaceId", d."projectId", d.id, d."queueJobId") AND o."eventType" = 'DEPLOYMENT_REQUESTED')
    UNION ALL
    SELECT 'outbox_publication_state_mismatch', count(*) FROM outbox
    WHERE (status = 'PUBLISHED') <> ("publishedAt" IS NOT NULL)
       OR (status = 'PUBLISHING') <> ("leaseToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL)
    UNION ALL
    SELECT 'log_notification_range_invalid_or_overlapping', count(*) FROM log_ranges n
    WHERE "fromSequence" <= 0 OR "fromSequence" > "toSequence" OR "fromSequence" <= preceding_end
       OR NOT EXISTS (SELECT 1 FROM public.deployment_log_sequences s
                      WHERE (s."workspaceId", s."deploymentId") = (n."workspaceId", n."deploymentId")
                         AND s.value >= n."toSequence")
    UNION ALL
    SELECT 'duplicate_deployment_key_groups', count(*) FROM (
      SELECT 1 FROM public.deployments WHERE "idempotencyKey" IS NOT NULL
      GROUP BY "workspaceId", "projectId", environment, "idempotencyKey" HAVING count(*) > 1) groups
    UNION ALL
    SELECT 'duplicate_source_groups', count(*) FROM (
      SELECT 1 FROM public.deployment_source_preparations
      GROUP BY "workspaceId", "projectId", "deploymentId" HAVING count(*) > 1) groups
    UNION ALL
    SELECT 'duplicate_build_attempt_groups', count(*) FROM (
      SELECT 1 FROM public.deployment_builds
      GROUP BY "workspaceId", "projectId", "deploymentId", "buildAttempt" HAVING count(*) > 1) groups
    UNION ALL
    SELECT 'duplicate_runtime_attempt_groups', count(*) FROM (
      SELECT 1 FROM public.deployment_runtime_instances
      GROUP BY "workspaceId", "projectId", "deploymentId", "runtimeAttempt" HAVING count(*) > 1) groups
    UNION ALL
    SELECT 'duplicate_outbox_event_groups', count(*) FROM (
      SELECT 1 FROM public.deployment_outbox_events
      GROUP BY "workspaceId", "projectId", "deploymentId", "eventType" HAVING count(*) > 1) groups
    UNION ALL
    SELECT 'duplicate_outbox_job_groups', count(*) FROM (
      SELECT 1 FROM public.deployment_outbox_events GROUP BY "jobId" HAVING count(*) > 1) groups
    UNION ALL
    SELECT 'duplicate_recovery_key_groups', count(*) FROM (
      SELECT 1 FROM public.deployment_recovery_attempts
      GROUP BY "workspaceId", "projectId", "deploymentId", "idempotencyKey" HAVING count(*) > 1) groups
    UNION ALL
    SELECT 'duplicate_health_generation_groups', count(*) FROM (
      SELECT 1 FROM public.deployment_health_states
      GROUP BY "workspaceId", "projectId", "deploymentId", "runtimeInstanceId", generation HAVING count(*) > 1) groups
),
cohorts(kind, expected_rows, other_rows) AS (
    SELECT 'deployments', count(*) FILTER (WHERE status = 'STOPPED'), count(*) FILTER (WHERE status <> 'STOPPED') FROM public.deployments
    UNION ALL SELECT 'builds', count(*) FILTER (WHERE status = 'SUCCEEDED'), count(*) FILTER (WHERE status <> 'SUCCEEDED') FROM public.deployment_builds
    UNION ALL SELECT 'runtimes', count(*) FILTER (WHERE status = 'STOPPED'), count(*) FILTER (WHERE status <> 'STOPPED') FROM public.deployment_runtime_instances
    UNION ALL SELECT 'sources', count(*) FILTER (WHERE status = 'READY'), count(*) FILTER (WHERE status <> 'READY') FROM public.deployment_source_preparations
    UNION ALL SELECT 'outbox', count(*) FILTER (WHERE status = 'PUBLISHED'), count(*) FILTER (WHERE status <> 'PUBLISHED') FROM public.deployment_outbox_events
    UNION ALL SELECT 'log_outbox', count(*) FILTER (WHERE status = 'PUBLISHED'), count(*) FILTER (WHERE status <> 'PUBLISHED') FROM public.deployment_log_notification_outbox
    UNION ALL SELECT 'recovery', count(*) FILTER (WHERE status NOT IN ('REQUESTED', 'RUNNING')), count(*) FILTER (WHERE status IN ('REQUESTED', 'RUNNING')) FROM public.deployment_recovery_attempts
)
SELECT jsonb_build_object(
    'read_only_primary', NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'on',
    'cohorts', (SELECT jsonb_object_agg(kind, jsonb_build_object('expected', expected_rows, 'other', other_rows)) FROM cohorts),
    'findings', (SELECT jsonb_object_agg(finding, affected) FROM findings),
    'leases', (SELECT coalesce(jsonb_object_agg(kind, to_jsonb(lease_counts) - 'kind'), '{}'::jsonb) FROM lease_counts),
    'health_states', (SELECT count(*) FROM public.deployment_health_states),
    'health_checks', (SELECT count(*) FROM public.deployment_health_checks)
);
COMMIT;
