BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=44) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.members ADD COLUMN status text NOT NULL DEFAULT 'active'
      CHECK (status IN ('active','inactive','suspended','closed'));
    ALTER TABLE vidyanidhi.audit_events DROP CONSTRAINT audit_events_event_type_check;
    ALTER TABLE vidyanidhi.audit_events ADD CHECK(event_type IN (
      'collection_recorded','savings_posted','loan_submitted','loan_approved','loan_rejected','cash_closed','loan_second_approved','member_status_changed'
    ));
    CREATE FUNCTION vidyanidhi.require_active_member() RETURNS trigger
    LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $active$
    BEGIN
      PERFORM 1 FROM vidyanidhi.members WHERE society_id=NEW.society_id AND id=NEW.member_id AND status='active' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'An active member is required' USING ERRCODE='42501'; END IF;
      RETURN NEW;
    END;
    $active$;
    CREATE TRIGGER active_member_before_loan BEFORE INSERT ON vidyanidhi.loan_applications
      FOR EACH ROW EXECUTE FUNCTION vidyanidhi.require_active_member();
    CREATE TRIGGER active_member_before_disbursement BEFORE INSERT ON vidyanidhi.disbursed_loans
      FOR EACH ROW EXECUTE FUNCTION vidyanidhi.require_active_member();
    CREATE TRIGGER active_member_before_assignment BEFORE INSERT ON vidyanidhi.member_assignments
      FOR EACH ROW EXECUTE FUNCTION vidyanidhi.require_active_member();
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (44);
END;
$migration$;
COMMIT;
