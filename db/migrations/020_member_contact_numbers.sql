BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=20) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.members
        ADD COLUMN mobile text,
        ADD COLUMN nominee_mobile text,
        ADD CHECK ((mobile IS NULL AND nominee_mobile IS NULL) OR (
            mobile IS NOT NULL AND nominee_mobile IS NOT NULL AND
            mobile ~ '^01[3-9][0-9]{8}$' AND nominee_mobile ~ '^01[3-9][0-9]{8}$'
        ));
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (20);
END;
$migration$;
COMMIT;
