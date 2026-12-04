BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 2) THEN
        RETURN;
    END IF;

    ALTER TABLE vidyanidhi.staff_accounts
        ADD COLUMN role text,
        ADD CONSTRAINT staff_known_role CHECK (role IN ('admin', 'manager', 'credit_officer')),
        ADD CONSTRAINT enabled_staff_requires_role CHECK (NOT enabled OR role IS NOT NULL),
        ADD CONSTRAINT staff_society_account UNIQUE (society_id, id),
        ADD CONSTRAINT staff_assignment_eligibility UNIQUE (society_id, id, role, enabled);

    ALTER TABLE vidyanidhi.members
        ADD CONSTRAINT members_society_member UNIQUE (society_id, id);

    CREATE TABLE vidyanidhi.member_assignments (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        society_id bigint NOT NULL,
        member_id bigint NOT NULL,
        officer_id bigint NOT NULL,
        assigned_at timestamptz NOT NULL DEFAULT now(),
        released_at timestamptz,
        active_role text GENERATED ALWAYS AS (
            CASE WHEN released_at IS NULL THEN 'credit_officer'::text END
        ) STORED,
        active_enabled boolean GENERATED ALWAYS AS (
            CASE WHEN released_at IS NULL THEN true END
        ) STORED,
        CHECK (released_at IS NULL OR released_at >= assigned_at),
        FOREIGN KEY (society_id, member_id) REFERENCES vidyanidhi.members (society_id, id),
        FOREIGN KEY (society_id, officer_id) REFERENCES vidyanidhi.staff_accounts (society_id, id),
        FOREIGN KEY (society_id, officer_id, active_role, active_enabled)
            REFERENCES vidyanidhi.staff_accounts (society_id, id, role, enabled)
    );

    CREATE UNIQUE INDEX member_one_active_assignment
        ON vidyanidhi.member_assignments (society_id, member_id)
        WHERE released_at IS NULL;

    CREATE INDEX officer_active_members
        ON vidyanidhi.member_assignments (society_id, officer_id, member_id)
        WHERE released_at IS NULL;

    INSERT INTO vidyanidhi.schema_migrations (version) VALUES (2);
END;
$migration$;

COMMIT;
