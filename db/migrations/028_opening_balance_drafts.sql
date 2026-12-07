BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=28) THEN RETURN; END IF;
    CREATE TABLE vidyanidhi.opening_balance_drafts (
      society_id bigint PRIMARY KEY,
      saved_by bigint NOT NULL,
      revision uuid NOT NULL,
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object'),
      saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      FOREIGN KEY (society_id,saved_by) REFERENCES vidyanidhi.staff_accounts(society_id,id)
    );
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (28);
END;
$migration$;
COMMIT;
