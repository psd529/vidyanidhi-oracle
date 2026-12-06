BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=19) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.staff_accounts
        ADD COLUMN can_manage_assignments boolean NOT NULL DEFAULT false,
        ADD COLUMN supervising_manager_id bigint,
        ADD CHECK (role = 'manager' OR NOT can_manage_assignments),
        ADD CHECK (supervising_manager_id IS NULL OR role = 'credit_officer'),
        ADD FOREIGN KEY (society_id, supervising_manager_id) REFERENCES vidyanidhi.staff_accounts(society_id,id);
    CREATE TABLE vidyanidhi.assignment_audit (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        society_id bigint NOT NULL,
        member_id bigint NOT NULL,
        actor_id bigint NOT NULL,
        prior_officer_id bigint,
        new_officer_id bigint NOT NULL,
        changed_at timestamptz NOT NULL,
        FOREIGN KEY (society_id,member_id) REFERENCES vidyanidhi.members(society_id,id),
        FOREIGN KEY (society_id,actor_id) REFERENCES vidyanidhi.staff_accounts(society_id,id),
        FOREIGN KEY (society_id,prior_officer_id) REFERENCES vidyanidhi.staff_accounts(society_id,id),
        FOREIGN KEY (society_id,new_officer_id) REFERENCES vidyanidhi.staff_accounts(society_id,id)
    );
    CREATE INDEX assignment_audit_member_recent ON vidyanidhi.assignment_audit(society_id,member_id,id DESC);
    CREATE TRIGGER assignment_audit_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON vidyanidhi.assignment_audit
        FOR EACH STATEMENT EXECUTE FUNCTION vidyanidhi.audit_append_only();
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (19);
END;
$migration$;
COMMIT;
