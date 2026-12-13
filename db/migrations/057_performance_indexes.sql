BEGIN;
SET LOCAL lock_timeout = '3s';
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=57) THEN
        RETURN;
    END IF;

    CREATE INDEX journal_entries_day ON vidyanidhi.journal_entries(society_id,entry_day)
        WHERE posted_at IS NOT NULL;
    CREATE INDEX journal_lines_account ON vidyanidhi.journal_lines(society_id,account_code,journal_id);

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (57);
END;
$migration$;

COMMIT;
