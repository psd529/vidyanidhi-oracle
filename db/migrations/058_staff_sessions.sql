BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=58) THEN
        RETURN;
    END IF;

    CREATE TABLE vidyanidhi.staff_sessions (
        token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
        society_id bigint NOT NULL,
        staff_id bigint NOT NULL,
        expires_at timestamptz NOT NULL,
        temporary boolean NOT NULL,
        return_path text NOT NULL DEFAULT '' CHECK (length(return_path) <= 1500),
        FOREIGN KEY (society_id,staff_id) REFERENCES vidyanidhi.staff_accounts(society_id,id) ON DELETE CASCADE
    );
    CREATE INDEX staff_sessions_expiry ON vidyanidhi.staff_sessions(expires_at);
    CREATE INDEX staff_sessions_staff ON vidyanidhi.staff_sessions(society_id,staff_id);
    REVOKE ALL ON vidyanidhi.staff_sessions FROM PUBLIC;

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (58);
END;
$migration$;

COMMIT;
