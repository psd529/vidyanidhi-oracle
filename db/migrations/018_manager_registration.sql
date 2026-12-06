BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=18) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.staff_accounts ADD COLUMN can_register_members boolean NOT NULL DEFAULT false;
    ALTER TABLE vidyanidhi.staff_accounts ADD CHECK (role = 'manager' OR NOT can_register_members);
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (18);
END;
$migration$;
COMMIT;
