BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=67) THEN RETURN; END IF;
  -- Name-based officer switch on a shared PC (no PIN): logout carrying
  -- next_email records officer_switch with an "A → B" target. staff_locked
  -- is re-added: idle-lock already emits it but later check lists dropped it.
  ALTER TABLE vidyanidhi.audit_events DROP CONSTRAINT audit_events_event_type_check;
  ALTER TABLE vidyanidhi.audit_events ADD CHECK(event_type IN (
    'collection_recorded','savings_posted','loan_submitted','loan_approved','loan_rejected','cash_closed',
    'loan_second_approved','member_status_changed','member_deleted',
    'staff_signed_in','staff_signed_out','staff_locked','officer_created','permission_changed',
    'pin_set','pin_reset','pin_login_failed','officer_switched','officer_switch',
    'officer_password_reset','officer_disabled','officer_enabled',
    'settlement_proposed','settlement_approved','settlement_rejected'
  ));
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (67);
END;
$migration$;
COMMIT;
