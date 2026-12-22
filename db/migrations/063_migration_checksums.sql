BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=63) THEN RETURN; END IF;
  -- The migration runner records each applied file's SHA-256 here (backfilled
  -- trust-on-first-use for older rows) and refuses to run if an applied
  -- migration file is edited afterwards.
  ALTER TABLE vidyanidhi.schema_migrations ADD COLUMN IF NOT EXISTS checksum text;
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (63);
END;
$migration$;
COMMIT;
