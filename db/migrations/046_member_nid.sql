BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=46) THEN RETURN; END IF;
  ALTER TABLE vidyanidhi.members ADD COLUMN national_id text CHECK (national_id IS NULL OR national_id ~ '^(\d{10}|\d{13}|\d{17})$');
  ALTER TABLE vidyanidhi.members ADD COLUMN area text CHECK (area IS NULL OR char_length(btrim(area)) BETWEEN 1 AND 80);
  CREATE UNIQUE INDEX members_national_id_unique ON vidyanidhi.members(society_id,national_id) WHERE national_id IS NOT NULL;
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (46);
END;
$migration$;
COMMIT;
