BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM vidyanidhi.schema_migrations WHERE version=82) THEN RETURN; END IF;

  CREATE OR REPLACE FUNCTION vidyanidhi.delete_member_profile(sid bigint,aid bigint,mid bigint,confirmation text)
    RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $delete_member$
  BEGIN
    PERFORM vidyanidhi.require_admin(sid,aid);
    PERFORM 1 FROM vidyanidhi.members
      WHERE society_id=sid AND id=mid AND member_number=confirmation FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    DELETE FROM vidyanidhi.member_identity_documents WHERE society_id=sid AND member_id=mid;
    DELETE FROM vidyanidhi.members WHERE society_id=sid AND id=mid;
    INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
      VALUES(sid,aid,'member_deleted',mid::text);
    RETURN true;
  END;
  $delete_member$;

  ALTER TABLE vidyanidhi.audit_events DROP CONSTRAINT audit_events_event_type_check;
  ALTER TABLE vidyanidhi.audit_events ADD CHECK(event_type IN (
    'collection_recorded','savings_posted','loan_submitted','loan_approved','loan_rejected','cash_closed',
    'loan_second_approved','member_status_changed','member_deleted',
    'staff_signed_in','staff_signed_out','staff_locked','officer_created','permission_changed',
    'pin_set','pin_reset','pin_login_failed','officer_switched','officer_switch',
    'officer_password_reset','officer_disabled','officer_enabled','officer_deleted',
    'settlement_proposed','settlement_approved','settlement_rejected',
    'expense_recorded','expense_requested','expense_approved','expense_rejected','expense_reversed'
  ));

  CREATE FUNCTION vidyanidhi.delete_officer_account(org bigint,actor bigint,staff bigint,confirmation text)
    RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $delete_officer$
  BEGIN
    PERFORM vidyanidhi.require_admin(org,actor);
    DELETE FROM vidyanidhi.staff_accounts
      WHERE society_id=org AND id=staff AND id<>actor AND role IN ('manager','credit_officer')
        AND NOT enabled AND username=confirmation;
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
      VALUES(org,actor,'officer_deleted',staff::text);
    RETURN true;
  END;
  $delete_officer$;
  REVOKE ALL ON FUNCTION vidyanidhi.delete_officer_account(bigint,bigint,bigint,text) FROM PUBLIC;
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (82);
END;
$migration$;
COMMIT;
