BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=17) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.members ADD COLUMN photo_type text, ADD COLUMN photo_bytes bytea,
        ADD CHECK ((photo_type IS NULL AND photo_bytes IS NULL) OR
            (photo_type IS NOT NULL AND photo_type IN ('image/jpeg','image/png') AND photo_bytes IS NOT NULL AND octet_length(photo_bytes) BETWEEN 1 AND 500000));
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (17);
END;
$migration$;
COMMIT;
