BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=49) THEN RETURN; END IF;
  ALTER TABLE vidyanidhi.staff_accounts
    ADD COLUMN can_edit_members boolean NOT NULL DEFAULT false,
    ADD COLUMN can_delete_members boolean NOT NULL DEFAULT false,
    ADD CHECK (NOT can_delete_members OR role='manager');
  ALTER TABLE vidyanidhi.audit_events DROP CONSTRAINT audit_events_event_type_check;
  ALTER TABLE vidyanidhi.audit_events ADD CHECK(event_type IN (
    'collection_recorded','savings_posted','loan_submitted','loan_approved','loan_rejected','cash_closed',
    'loan_second_approved','member_status_changed','member_deleted'
  ));
  CREATE FUNCTION vidyanidhi.delete_member_profile(sid bigint,aid bigint,mid bigint,confirmation text)
    RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $remove$
    DECLARE staff_role text;
    BEGIN
      SELECT role INTO staff_role FROM vidyanidhi.staff_accounts WHERE society_id=sid AND id=aid AND enabled
        AND NOT password_change_required AND (role='admin' OR (role='manager' AND can_delete_members)) FOR SHARE;
      IF NOT FOUND THEN RETURN false; END IF;
      PERFORM 1 FROM vidyanidhi.members WHERE society_id=sid AND id=mid AND member_number=confirmation
        AND (staff_role='admin' OR registered_by=aid) FOR UPDATE;
      IF NOT FOUND THEN RETURN false; END IF;
      DELETE FROM vidyanidhi.member_identity_documents WHERE society_id=sid AND member_id=mid;
      DELETE FROM vidyanidhi.members WHERE society_id=sid AND id=mid;
      INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
        VALUES(sid,aid,'member_deleted',mid::text);
      RETURN true;
    END;
    $remove$;
  REVOKE ALL ON FUNCTION vidyanidhi.delete_member_profile(bigint,bigint,bigint,text) FROM PUBLIC;
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (49);
END;
$migration$;
COMMIT;
