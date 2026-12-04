BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 4) THEN
        RETURN;
    END IF;

    -- Preserve existing account behavior. Only newly provisioned accounts start as temporary.
    ALTER TABLE vidyanidhi.staff_accounts
        ADD COLUMN password_change_required boolean NOT NULL DEFAULT false;
    ALTER TABLE vidyanidhi.staff_accounts
        ALTER COLUMN password_change_required SET DEFAULT true;

    INSERT INTO vidyanidhi.schema_migrations (version) VALUES (4);
END;
$migration$;

COMMIT;
