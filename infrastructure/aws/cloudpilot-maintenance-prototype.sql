-- Disposable proof of the lock protocol. Never apply to CloudPilot.
CREATE TABLE fixture_admission (singleton boolean PRIMARY KEY CHECK (singleton), open boolean NOT NULL);
INSERT INTO fixture_admission VALUES (true, true);
CREATE TABLE fixture_work (id bigint PRIMARY KEY);
CREATE TABLE fixture_outbox (work_id bigint PRIMARY KEY REFERENCES fixture_work(id));

CREATE FUNCTION fixture_accept(work_id bigint) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE allowed boolean;
BEGIN
  IF NOT pg_try_advisory_xact_lock_shared(51383, 3) THEN
    RETURN false;
  END IF;
  SELECT open INTO STRICT allowed FROM fixture_admission WHERE singleton FOR SHARE;
  IF NOT allowed THEN
    RETURN false;
  END IF;
  INSERT INTO fixture_work VALUES (work_id);
  INSERT INTO fixture_outbox VALUES (work_id);
  RETURN true;
END;
$$;

CREATE FUNCTION fixture_close() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(51383, 3);
  UPDATE fixture_admission SET open=false;
END;
$$;
