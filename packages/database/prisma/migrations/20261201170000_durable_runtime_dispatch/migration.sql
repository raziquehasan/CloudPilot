BEGIN;

CREATE TYPE public."RuntimeLifecycleAction" AS ENUM ('start', 'stop', 'restart');
CREATE TYPE public."RuntimeLifecycleState" AS ENUM ('PENDING', 'ISSUING', 'SUCCEEDED', 'REVIEW');

CREATE TABLE public.runtime_lifecycle_intents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "workspaceId" uuid NOT NULL,
    "projectId" uuid NOT NULL,
    "deploymentId" uuid NOT NULL,
    "runtimeInstanceId" uuid NOT NULL,
    "buildId" uuid NOT NULL,
    "idempotencyKey" varchar(128) NOT NULL,
    action public."RuntimeLifecycleAction" NOT NULL,
    state public."RuntimeLifecycleState" NOT NULL DEFAULT 'PENDING',
    "issuedContainerId" text,
    "sourceStartedAt" text,
    "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT runtime_intent_scope_key UNIQUE ("workspaceId", "projectId", "deploymentId", "idempotencyKey"),
    CONSTRAINT runtime_intent_runtime_fkey FOREIGN KEY ("workspaceId", "projectId", "deploymentId", "runtimeInstanceId")
        REFERENCES public.deployment_runtime_instances ("workspaceId", "projectId", "deploymentId", id)
        ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX runtime_intent_one_active
    ON public.runtime_lifecycle_intents ("runtimeInstanceId")
    WHERE state IN ('PENDING', 'ISSUING', 'REVIEW');

CREATE TABLE public.runtime_dispatch_outbox (
    id uuid PRIMARY KEY,
    "intentId" uuid UNIQUE REFERENCES public.runtime_lifecycle_intents(id) ON DELETE CASCADE ON UPDATE CASCADE,
    "recoveryId" uuid UNIQUE REFERENCES public.deployment_recovery_attempts(id) ON DELETE CASCADE ON UPDATE CASCADE,
    "nextAttemptAt" timestamp(3) DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT runtime_dispatch_exact_parent CHECK (
        ("intentId" = id AND "recoveryId" IS NULL AND "intentId" IS NOT NULL)
        OR ("recoveryId" = id AND "intentId" IS NULL AND "recoveryId" IS NOT NULL)
    )
);
CREATE INDEX runtime_dispatch_due_idx ON public.runtime_dispatch_outbox ("nextAttemptAt", id);

-- Retain already accepted manual recovery across the upgrade.
INSERT INTO public.runtime_dispatch_outbox (id, "recoveryId")
SELECT id, id FROM public.deployment_recovery_attempts
WHERE trigger = 'MANUAL' AND status IN ('REQUESTED', 'RUNNING');

REVOKE ALL ON public.runtime_lifecycle_intents, public.runtime_dispatch_outbox FROM PUBLIC;
COMMIT;
