BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=38) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.members ADD COLUMN nominee_name text, ADD COLUMN nominee_relationship text,
      ADD CHECK ((nominee_name IS NULL AND nominee_relationship IS NULL) OR
        (nominee_name IS NOT NULL AND nominee_relationship IS NOT NULL AND nominee_mobile IS NOT NULL
         AND char_length(btrim(nominee_name)) BETWEEN 1 AND 100 AND char_length(btrim(nominee_relationship)) BETWEEN 1 AND 60));
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (38);
END;
$migration$;
COMMIT;
