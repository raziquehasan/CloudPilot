-- Read-only assertions consumed by the Phase 6 evidence collector.
SELECT 'admission_epoch', epoch
FROM public.maintenance_admission
WHERE singleton AND NOT open AND EXISTS (
  SELECT 1 FROM public.submission_fence WHERE singleton AND sealed
);

WITH expected(relation, name) AS (VALUES
  ('deployments', 'cloudpilot_submission_guard'),
  ('runtime_lifecycle_intents', 'cloudpilot_submission_guard'),
  ('runtime_lifecycle_intents', 'cloudpilot_continuation_guard'),
  ('runtime_lifecycle_intents', 'cloudpilot_reactivation_guard'),
  ('deployment_recovery_attempts', 'cloudpilot_submission_guard'),
  ('deployment_recovery_attempts', 'cloudpilot_continuation_guard'),
  ('deployment_recovery_attempts', 'cloudpilot_reactivation_guard'),
  ('runtime_dispatch_outbox', 'cloudpilot_submission_guard'),
  ('runtime_dispatch_outbox', 'cloudpilot_continuation_guard'),
  ('deployment_outbox_events', 'cloudpilot_submission_guard'),
  ('deployment_outbox_events', 'cloudpilot_continuation_guard'),
  ('deployment_builds', 'cloudpilot_continuation_guard'),
  ('deployment_runtime_instances', 'cloudpilot_continuation_guard'),
  ('application_routes', 'cloudpilot_submission_guard'),
  ('application_routes', 'cloudpilot_route_guard'),
  ('maintenance_admission', 'cloudpilot_require_unsealed')
)
SELECT 'enabled_guards', count(*) FROM expected e
JOIN pg_trigger t ON t.tgrelid = to_regclass('public.' || e.relation) AND t.tgname = e.name
WHERE t.tgenabled = 'A'
  AND t.tgfoid = CASE WHEN e.relation = 'maintenance_admission'
                     THEN 'public.cloudpilot_require_unsealed()'::regprocedure
                     ELSE 'public.cloudpilot_guard_submission()'::regprocedure END;

WITH protected(relation) AS (VALUES
  ('public.maintenance_admission'), ('public.maintenance_admission_audit'), ('public.submission_fence')
)
SELECT 'isolated_app_roles', count(*) FROM pg_roles r
WHERE rolname IN ('cloudpilot_api', 'cloudpilot_worker')
  AND rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
  AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid)
  AND NOT has_database_privilege(r.oid, current_database(), 'CREATE,TEMP')
  AND NOT has_parameter_privilege(r.oid, 'session_replication_role', 'SET')
  AND NOT EXISTS (SELECT 1 FROM pg_namespace WHERE has_schema_privilege(r.oid, oid, 'CREATE'))
  AND NOT EXISTS (SELECT 1 FROM pg_class WHERE relowner = r.oid)
  AND NOT EXISTS (
    SELECT 1 FROM protected p
    WHERE has_table_privilege(r.oid, p.relation, 'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
       OR has_any_column_privilege(r.oid, p.relation, 'INSERT,UPDATE,REFERENCES')
  )
  AND has_function_privilege(r.oid, 'public.cloudpilot_admit_work()', 'EXECUTE')
  AND NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND p.prosecdef AND p.oid <> 'public.cloudpilot_admit_work()'::regprocedure
      AND has_function_privilege(r.oid, p.oid, 'EXECUTE')
  );
