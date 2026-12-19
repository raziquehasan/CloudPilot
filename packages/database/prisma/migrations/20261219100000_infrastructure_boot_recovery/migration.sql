BEGIN;
ALTER TABLE public.deployment_runtime_instances
  ADD COLUMN "desiredState" varchar(16) CHECK ("desiredState" IN ('RUNNING', 'STOPPED')),
  ADD COLUMN "bootGeneration" varchar(128),
  ADD COLUMN "dockerStartedAt" text;
ALTER TYPE public."RuntimeLifecycleAction" ADD VALUE 'boot';
ALTER TABLE public.runtime_lifecycle_intents
  ADD COLUMN "bootRecoveryGeneration" varchar(128),
  ADD COLUMN "bootAttempts" integer NOT NULL DEFAULT 0 CHECK ("bootAttempts" >= 0);
-- Existing rows without an explicit lifecycle request remain unknown until a
-- live owned container and successful deployment audit establish a baseline.
UPDATE public.deployment_runtime_instances r
SET "desiredState" = CASE WHEN i.action = 'stop' THEN 'STOPPED' WHEN i.state = 'SUCCEEDED' THEN 'RUNNING' ELSE NULL END
FROM (SELECT DISTINCT ON ("runtimeInstanceId") "runtimeInstanceId", action, state
      FROM public.runtime_lifecycle_intents
      ORDER BY "runtimeInstanceId", "createdAt" DESC, id DESC) i
WHERE r.id = i."runtimeInstanceId";
-- The worker may reserve only existing lifecycle intents and their outbox.
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'cloudpilot_worker') THEN
    GRANT INSERT ON public.runtime_lifecycle_intents, public.runtime_dispatch_outbox TO cloudpilot_worker;
  END IF;
END $$;
COMMIT;
