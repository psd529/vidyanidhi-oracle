BEGIN;

-- Serialize migration runs and record the version in the same transaction.
SELECT pg_advisory_xact_lock(60190401);
CREATE SCHEMA IF NOT EXISTS vidyanidhi;

CREATE TABLE IF NOT EXISTS vidyanidhi.schema_migrations (
    version integer PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 1) THEN
        RETURN;
    END IF;

    CREATE TABLE vidyanidhi.societies (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        name text NOT NULL CHECK (btrim(name) <> ''),
        created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE vidyanidhi.staff_accounts (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        society_id bigint NOT NULL REFERENCES vidyanidhi.societies(id),
        username text NOT NULL CHECK (username = lower(btrim(username)) AND username <> ''),
        password_hash text NOT NULL CHECK (btrim(password_hash) <> ''),
        enabled boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (society_id, username)
    );

    CREATE TABLE vidyanidhi.members (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        society_id bigint NOT NULL REFERENCES vidyanidhi.societies(id),
        member_number text NOT NULL CHECK (member_number = btrim(member_number) AND member_number <> ''),
        full_name text NOT NULL CHECK (btrim(full_name) <> ''),
        joined_on date,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (society_id, member_number)
    );

    INSERT INTO vidyanidhi.schema_migrations (version) VALUES (1);
END;
$migration$;

COMMIT;
