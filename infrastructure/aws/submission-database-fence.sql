-- Owner-managed rollout DDL. Install against the existing Phase 6 schema so
-- the same guards apply to the running release, candidate, and rollback.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;

CREATE TABLE IF NOT EXISTS public.submission_fence (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  sealed boolean NOT NULL DEFAULT false
);
INSERT INTO public.submission_fence (singleton) VALUES (true) ON CONFLICT DO NOTHING;
REVOKE ALL ON public.submission_fence FROM PUBLIC, cloudpilot_api, cloudpilot_worker;

CREATE OR REPLACE FUNCTION public.cloudpilot_guard_submission() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  accepting boolean;
  frozen boolean;
BEGIN
  -- Share the operator's transaction lock. Row locks additionally reject
  -- stale REPEATABLE READ and SERIALIZABLE snapshots after a transition.
  IF NOT pg_try_advisory_xact_lock_shared(51383, 3) THEN
    RAISE EXCEPTION 'workload admission is transitioning' USING ERRCODE = '55000';
  END IF;
  SELECT open INTO STRICT accepting FROM public.maintenance_admission WHERE singleton FOR SHARE;
  SELECT sealed INTO STRICT frozen FROM public.submission_fence WHERE singleton FOR SHARE;
  IF (TG_ARGV[0] = 'new' AND NOT accepting) OR frozen THEN
    RAISE EXCEPTION 'workload admission is closed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.cloudpilot_guard_submission() FROM PUBLIC, cloudpilot_api, cloudpilot_worker;

CREATE OR REPLACE TRIGGER cloudpilot_submission_guard BEFORE INSERT ON public.deployments
  FOR EACH ROW EXECUTE FUNCTION public.cloudpilot_guard_submission('new');
CREATE OR REPLACE TRIGGER cloudpilot_submission_guard BEFORE INSERT ON public.runtime_lifecycle_intents
  FOR EACH ROW EXECUTE FUNCTION public.cloudpilot_guard_submission('new');
CREATE OR REPLACE TRIGGER cloudpilot_submission_guard BEFORE INSERT ON public.deployment_recovery_attempts
  FOR EACH ROW EXECUTE FUNCTION public.cloudpilot_guard_submission('new');
CREATE OR REPLACE TRIGGER cloudpilot_submission_guard BEFORE INSERT ON public.runtime_dispatch_outbox
  FOR EACH ROW EXECUTE FUNCTION public.cloudpilot_guard_submission('new');
CREATE OR REPLACE TRIGGER cloudpilot_continuation_guard BEFORE UPDATE ON public.runtime_lifecycle_intents
  FOR EACH ROW EXECUTE FUNCTION public.cloudpilot_guard_submission('continuation');
CREATE OR REPLACE TRIGGER cloudpilot_continuation_guard BEFORE UPDATE ON public.deployment_recovery_attempts
  FOR EACH ROW EXECUTE FUNCTION public.cloudpilot_guard_submission('continuation');
CREATE OR REPLACE TRIGGER cloudpilot_reactivation_guard BEFORE UPDATE ON public.runtime_lifecycle_intents
  FOR EACH ROW WHEN (NEW.state = 'PENDING' AND OLD.state <> 'PENDING')
  EXECUTE FUNCTION public.cloudpilot_guard_submission('new');
CREATE OR REPLACE TRIGGER cloudpilot_reactivation_guard BEFORE UPDATE ON public.deployment_recovery_attempts
  FOR EACH ROW WHEN (NEW.status = 'REQUESTED' AND OLD.status NOT IN ('REQUESTED', 'RUNNING'))
  EXECUTE FUNCTION public.cloudpilot_guard_submission('new');

CREATE OR REPLACE TRIGGER cloudpilot_submission_guard BEFORE INSERT ON public.deployment_outbox_events
  FOR EACH ROW WHEN (NEW."eventType" = 'DEPLOYMENT_REQUESTED')
  EXECUTE FUNCTION public.cloudpilot_guard_submission('new');
CREATE OR REPLACE TRIGGER cloudpilot_continuation_guard BEFORE INSERT OR UPDATE ON public.deployment_outbox_events
  FOR EACH ROW EXECUTE FUNCTION public.cloudpilot_guard_submission('continuation');
CREATE OR REPLACE TRIGGER cloudpilot_continuation_guard BEFORE UPDATE ON public.runtime_dispatch_outbox
  FOR EACH ROW EXECUTE FUNCTION public.cloudpilot_guard_submission('continuation');
CREATE OR REPLACE TRIGGER cloudpilot_continuation_guard BEFORE INSERT ON public.deployment_builds
  FOR EACH ROW EXECUTE FUNCTION public.cloudpilot_guard_submission('continuation');
CREATE OR REPLACE TRIGGER cloudpilot_continuation_guard BEFORE INSERT ON public.deployment_runtime_instances
  FOR EACH ROW EXECUTE FUNCTION public.cloudpilot_guard_submission('continuation');

CREATE OR REPLACE TRIGGER cloudpilot_submission_guard BEFORE INSERT ON public.application_routes
  FOR EACH ROW EXECUTE FUNCTION public.cloudpilot_guard_submission('new');
CREATE OR REPLACE TRIGGER cloudpilot_route_guard BEFORE UPDATE ON public.application_routes
  FOR EACH ROW WHEN (
    (NEW.status IN ('PENDING', 'ACTIVE') AND (
      NEW.status IS DISTINCT FROM OLD.status OR NEW."runtimeInstanceId" IS DISTINCT FROM OLD."runtimeInstanceId"
      OR (NEW.kind = 'STABLE' AND NEW.revision IS DISTINCT FROM OLD.revision)
    )) OR (NEW.promote AND NOT OLD.promote)
  ) EXECUTE FUNCTION public.cloudpilot_guard_submission('new');

DO $$
DECLARE item record;
BEGIN
  FOR item IN SELECT tgrelid::regclass AS relation, tgname FROM pg_trigger
              WHERE tgfoid = 'public.cloudpilot_guard_submission()'::regprocedure
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ALWAYS TRIGGER %I', item.relation, item.tgname);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.cloudpilot_require_unsealed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF (SELECT sealed FROM public.submission_fence WHERE singleton FOR SHARE) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'release submission fence is sealed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.cloudpilot_require_unsealed() FROM PUBLIC, cloudpilot_api, cloudpilot_worker;
CREATE OR REPLACE TRIGGER cloudpilot_require_unsealed BEFORE UPDATE ON public.maintenance_admission
  FOR EACH ROW WHEN (NEW.open) EXECUTE FUNCTION public.cloudpilot_require_unsealed();
ALTER TABLE public.maintenance_admission ENABLE ALWAYS TRIGGER cloudpilot_require_unsealed;

-- Read-only admission/fence observation for the scoped worker role. The
-- worker uses this to enter and leave sealed-maintenance mode; SELECT is
-- deliberately the only privilege granted on the protected relations.
GRANT SELECT ON public.maintenance_admission, public.submission_fence TO cloudpilot_worker;
COMMIT;
