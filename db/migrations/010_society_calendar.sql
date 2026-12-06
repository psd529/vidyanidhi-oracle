BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 10) THEN RETURN; END IF;
    CREATE TABLE vidyanidhi.calendar_days (
        society_id bigint NOT NULL REFERENCES vidyanidhi.societies(id),
        day date NOT NULL,
        closed boolean NOT NULL,
        changed_by bigint NOT NULL,
        changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (society_id, day),
        FOREIGN KEY (society_id, changed_by) REFERENCES vidyanidhi.staff_accounts(society_id, id)
    );
    REVOKE ALL ON TABLE vidyanidhi.calendar_days FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (10);
END;
$migration$;
COMMIT;
