BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=47) THEN RETURN; END IF;
  ALTER TABLE vidyanidhi.staff_accounts ADD COLUMN display_name text CHECK (display_name IS NULL OR char_length(btrim(display_name)) BETWEEN 1 AND 100);
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (47);
END;
$migration$;
COMMIT;
