BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=60) THEN RETURN; END IF;
  ALTER TABLE vidyanidhi.staff_accounts ADD COLUMN pin_hash text;
  ALTER TABLE vidyanidhi.staff_accounts ADD COLUMN pin_failed_attempts integer NOT NULL DEFAULT 0;
  ALTER TABLE vidyanidhi.staff_accounts ADD COLUMN pin_locked_until timestamptz;
  ALTER TABLE vidyanidhi.audit_events DROP CONSTRAINT audit_events_event_type_check;
  ALTER TABLE vidyanidhi.audit_events ADD CHECK(event_type IN (
    'collection_recorded','savings_posted','loan_submitted','loan_approved','loan_rejected','cash_closed',
    'loan_second_approved','member_status_changed','member_deleted',
    'staff_signed_in','staff_signed_out','officer_created','permission_changed',
    'pin_set','pin_reset','pin_login_failed'
  ));
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (60);
END;
$migration$;
COMMIT;
