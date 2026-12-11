-- psql -v epoch=<closed epoch> -v sealed=true|false
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(51383, 3);
SELECT NOT open AND epoch = :'epoch'::bigint AS approved_epoch
FROM public.maintenance_admission WHERE singleton
\gset
\if :approved_epoch
  UPDATE public.submission_fence SET sealed = :'sealed'::boolean WHERE singleton;
\else
  DO $$ BEGIN RAISE EXCEPTION 'unexpected maintenance epoch'; END $$;
\endif
COMMIT;
