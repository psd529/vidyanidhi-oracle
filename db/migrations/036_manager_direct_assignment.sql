BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=36) THEN RETURN; END IF;
  ALTER TABLE vidyanidhi.member_assignments
    DROP CONSTRAINT member_assignments_society_id_officer_id_active_role_activ_fkey,
    DROP COLUMN active_role;
  ALTER TABLE vidyanidhi.member_assignments
    ADD COLUMN assigned_role text NOT NULL DEFAULT 'credit_officer' CHECK (assigned_role IN ('manager','credit_officer'));
  ALTER TABLE vidyanidhi.member_assignments
    ADD COLUMN active_role text GENERATED ALWAYS AS (CASE WHEN released_at IS NULL THEN assigned_role END) STORED,
    ADD CONSTRAINT member_assignment_active_staff
      FOREIGN KEY(society_id,officer_id,active_role,active_enabled)
      REFERENCES vidyanidhi.staff_accounts(society_id,id,role,enabled);
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (36);
END;
$migration$;
COMMIT;
