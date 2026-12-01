BEGIN;

CREATE TABLE public.maintenance_admission (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  open boolean NOT NULL,
  epoch bigint NOT NULL CHECK (epoch >= 0),
  "closedAt" timestamptz NOT NULL,
  "openedAt" timestamptz
);

CREATE TABLE public.maintenance_admission_audit (
  "requestId" uuid PRIMARY KEY,
  epoch bigint NOT NULL UNIQUE CHECK (epoch > 0),
  open boolean NOT NULL,
  operator text NOT NULL,
  reference text NOT NULL,
  "changedAt" timestamptz NOT NULL
);

INSERT INTO public.maintenance_admission (open, epoch, "closedAt")
VALUES (false, 0, clock_timestamp());

CREATE FUNCTION public.cloudpilot_admit_work() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE allowed boolean;
BEGIN
  IF NOT pg_try_advisory_xact_lock_shared(51383, 3) THEN
    RETURN false;
  END IF;
  SELECT open INTO STRICT allowed FROM public.maintenance_admission WHERE singleton FOR SHARE;
  RETURN allowed;
END;
$$;

CREATE FUNCTION public.cloudpilot_set_maintenance(
  requested_open boolean, expected_epoch bigint, request_id uuid, audit_reference text
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  current_state public.maintenance_admission%ROWTYPE;
  previous public.maintenance_admission_audit%ROWTYPE;
  changed_at timestamptz;
BEGIN
  IF requested_open IS NULL OR expected_epoch IS NULL OR expected_epoch < 0 OR request_id IS NULL
     OR audit_reference IS NULL OR audit_reference !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' THEN
    RAISE EXCEPTION 'invalid maintenance request';
  END IF;

  PERFORM pg_advisory_xact_lock(51383, 3);
  SELECT * INTO previous FROM public.maintenance_admission_audit WHERE "requestId" = request_id;
  IF FOUND THEN
    IF (previous.open, previous.operator, previous.reference, previous.epoch - 1)
       IS DISTINCT FROM (requested_open, session_user::text, audit_reference, expected_epoch) THEN
      RAISE EXCEPTION 'maintenance request conflict';
    END IF;
    RETURN previous.epoch;
  END IF;
  SELECT * INTO STRICT current_state FROM public.maintenance_admission WHERE singleton FOR UPDATE;
  IF current_state.epoch <> expected_epoch OR current_state.open = requested_open THEN
    RAISE EXCEPTION 'maintenance state conflict';
  END IF;
  changed_at := clock_timestamp();
  UPDATE public.maintenance_admission
     SET open = requested_open, epoch = expected_epoch + 1,
         "openedAt" = CASE WHEN requested_open THEN changed_at ELSE "openedAt" END,
         "closedAt" = CASE WHEN requested_open THEN "closedAt" ELSE changed_at END
   WHERE singleton;
  INSERT INTO public.maintenance_admission_audit VALUES
    (request_id, expected_epoch + 1, requested_open, session_user, audit_reference, changed_at);
  RETURN expected_epoch + 1;
END;
$$;

REVOKE ALL ON public.maintenance_admission, public.maintenance_admission_audit FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cloudpilot_admit_work() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cloudpilot_set_maintenance(boolean, bigint, uuid, text) FROM PUBLIC;

COMMIT;
