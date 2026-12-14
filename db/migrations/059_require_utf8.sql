BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF current_setting('server_encoding') <> 'UTF8' THEN
        RAISE EXCEPTION 'Vidyanidhi requires a UTF8 database (found %)', current_setting('server_encoding')
            USING HINT = 'Create the database with createdb -E UTF8 -T template0, then restore using the correct source encoding.';
    END IF;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (59) ON CONFLICT DO NOTHING;
END;
$migration$;

COMMIT;
