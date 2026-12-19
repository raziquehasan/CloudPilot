-- Run as the approved database owner before moving either application pin.
-- These fixed login names deliberately have no memberships or object ownership.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;

SELECT format('CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', name)
FROM unnest(ARRAY['cloudpilot_api', 'cloudpilot_worker']) AS name
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = name)
\gexec

SELECT format('REVOKE CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database())
\gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO cloudpilot_api, cloudpilot_worker;
SELECT format('GRANT CONNECT ON DATABASE %I TO cloudpilot_api, cloudpilot_worker', current_database())
\gexec

GRANT SELECT, INSERT, UPDATE ON
  public.users, public.sessions, public.accounts, public.workspaces,
  public.repositories, public.deployments, public.github_installations,
  public.deployment_outbox_events, public.deployment_log_notification_outbox,
  public.deployment_recovery_attempts, public.runtime_dispatch_outbox,
  public.application_routes
TO cloudpilot_api;
GRANT SELECT, INSERT ON public.workspace_members, public.audit_logs,
  public.runtime_lifecycle_intents
TO cloudpilot_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.projects, public.project_build_configurations,
  public.environment_variables, public.github_app_states, public.aws_inventory_connections
TO cloudpilot_api;
GRANT SELECT ON public.deployment_source_preparations, public.deployment_builds,
  public.deployment_build_logs, public.deployment_runtime_instances,
  public.deployment_health_states, public.deployment_health_checks,
  public.deployment_log_entries, public.deployment_log_sequences,
  public.alert_rules, public.alert_incidents, public.alert_events,
  public.alert_evaluation_states
TO cloudpilot_api;
-- Recovery and readiness probes verify applied migrations through
-- _prisma_migrations; read-only access is required for those checks
-- in both the API and the worker. The relation is created by the
-- migration runner, so the grant is applied only when it already
-- exists (rehearsal databases may legitimately predate it). SELECT
-- only: neither runtime role may modify the migration ledger.
DO $$
BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT ON public._prisma_migrations TO cloudpilot_api, cloudpilot_worker';
  END IF;
END $$;
-- API reconciliation and cancellation settle existing work in these tables.
GRANT UPDATE ON public.deployment_source_preparations, public.deployment_builds,
  public.deployment_runtime_instances, public.deployment_health_states, public.alert_incidents
TO cloudpilot_api;
GRANT INSERT ON public.alert_events TO cloudpilot_api;
GRANT DELETE ON public.deployment_log_notification_outbox TO cloudpilot_api;

GRANT SELECT ON public.projects, public.repositories, public.workspaces,
  public.github_installations, public.project_build_configurations, public.environment_variables,
  public.runtime_dispatch_outbox, public.alert_events
TO cloudpilot_worker;
-- Hosting route discovery and settlement serialize on the project
-- row with SELECT ... FOR UPDATE, which requires an UPDATE
-- privilege. Column-level UPDATE on the primary key is the
-- minimal grant that satisfies the lock without permitting the
-- worker to mutate project columns.
GRANT UPDATE (id) ON public.projects TO cloudpilot_worker;
GRANT SELECT, UPDATE ON public.deployments, public.runtime_lifecycle_intents,
  public.alert_rules
TO cloudpilot_worker;
GRANT SELECT, INSERT ON public.audit_logs, public.deployment_build_logs TO cloudpilot_worker;
GRANT INSERT ON public.runtime_lifecycle_intents, public.runtime_dispatch_outbox TO cloudpilot_worker;
GRANT SELECT, INSERT, UPDATE ON public.deployment_source_preparations,
  public.deployment_builds, public.deployment_runtime_instances, public.deployment_outbox_events,
  public.deployment_recovery_attempts, public.deployment_health_states, public.application_routes,
  public.deployment_log_sequences, public.deployment_log_entries,
  public.deployment_log_notification_outbox, public.alert_incidents, public.alert_evaluation_states
TO cloudpilot_worker;
GRANT SELECT, INSERT, DELETE ON public.deployment_health_checks TO cloudpilot_worker;
GRANT DELETE ON public.deployment_log_entries, public.deployment_log_notification_outbox TO cloudpilot_worker;
GRANT INSERT ON public.alert_rules, public.alert_events TO cloudpilot_worker;

REVOKE ALL ON public.maintenance_admission, public.maintenance_admission_audit
  FROM PUBLIC, cloudpilot_api, cloudpilot_worker;
REVOKE ALL ON FUNCTION public.cloudpilot_set_maintenance(boolean, bigint, uuid, text)
  FROM PUBLIC, cloudpilot_api, cloudpilot_worker;
GRANT EXECUTE ON FUNCTION public.cloudpilot_admit_work() TO cloudpilot_api, cloudpilot_worker;
COMMIT;
