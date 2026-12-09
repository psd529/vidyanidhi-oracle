BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=56) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.assignment_audit ALTER COLUMN new_officer_id DROP NOT NULL;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (56);
END;
$migration$;
COMMIT;
