BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=39) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.members
      ADD COLUMN birth_on date,
      ADD COLUMN current_address text,
      ADD COLUMN permanent_address text,
      ADD CHECK (birth_on IS NULL OR (joined_on IS NOT NULL AND joined_on>birth_on)),
      ADD CHECK (current_address IS NULL OR char_length(btrim(current_address)) BETWEEN 1 AND 180),
      ADD CHECK (permanent_address IS NULL OR char_length(btrim(permanent_address)) BETWEEN 1 AND 180);
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (39);
END;
$migration$;
COMMIT;
