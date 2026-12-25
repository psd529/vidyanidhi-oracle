BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM vidyanidhi.schema_migrations WHERE version=83) THEN RETURN; END IF;

  ALTER TABLE vidyanidhi.audit_events DROP CONSTRAINT audit_events_event_type_check;
  ALTER TABLE vidyanidhi.audit_events ADD CHECK(event_type IN (
    'collection_recorded','savings_posted','loan_submitted','loan_approved','loan_rejected','cash_closed',
    'loan_second_approved','member_status_changed','member_deleted',
    'staff_signed_in','staff_signed_out','staff_locked','officer_created','permission_changed',
    'pin_set','pin_reset','pin_login_failed','officer_switched','officer_switch',
    'officer_password_reset','officer_disabled','officer_enabled','officer_deleted',
    'settlement_proposed','settlement_approved','settlement_rejected',
    'expense_recorded','expense_requested','expense_approved','expense_rejected','expense_reversed',
    'member_factory_reset','officer_factory_reset'
  ));

  CREATE FUNCTION vidyanidhi.factory_reset(
    org bigint,actor bigint,token text,credential text,kind text,targets bigint[]
  ) RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $reset$
  DECLARE matched integer;
  BEGIN
    PERFORM vidyanidhi.require_admin(org,actor);
    PERFORM 1 FROM vidyanidhi.staff_sessions ss
      JOIN vidyanidhi.staff_accounts a ON (a.society_id,a.id)=(ss.society_id,ss.staff_id)
      WHERE ss.society_id=org AND ss.staff_id=actor AND ss.token_hash=token
        AND NOT ss.temporary AND ss.expires_at>now() AND a.pin_hash=credential
        AND (a.pin_locked_until IS NULL OR a.pin_locked_until<=now())
      FOR SHARE OF ss;
    IF NOT FOUND THEN RAISE EXCEPTION 'Admin PIN or session no longer valid' USING ERRCODE='42501'; END IF;

    IF coalesce(cardinality(targets),0)=0 OR kind IS NULL OR kind NOT IN ('members','officers') THEN
      RAISE EXCEPTION 'Invalid reset selection' USING ERRCODE='22023';
    END IF;

    IF kind='members' THEN
      DELETE FROM vidyanidhi.photo_transfers t
        WHERE t.society_id=org AND t.target_id=ANY(targets) AND t.kind IN ('member','nid');

      UPDATE vidyanidhi.members m SET
        full_name='সদস্য ' || m.member_number, guardian_name=NULL, mobile=NULL, birth_on=NULL,
        area=NULL, current_address=NULL, permanent_address=NULL, nominee_name=NULL,
        nominee_relationship=NULL, nominee_mobile=NULL, national_id=NULL, photo_type=NULL, photo_bytes=NULL
        WHERE m.society_id=org AND m.id=ANY(targets);
      GET DIAGNOSTICS matched=ROW_COUNT;

      DELETE FROM vidyanidhi.member_identity_documents d WHERE d.society_id=org AND d.member_id=ANY(targets);
    ELSE
      DELETE FROM vidyanidhi.photo_transfers t
        WHERE t.society_id=org AND t.target_id=ANY(targets) AND t.kind='officer';

      UPDATE vidyanidhi.staff_accounts s SET
        display_name=NULL, photo_type=NULL, photo_bytes=NULL, supervising_manager_id=NULL,
        can_register_members=DEFAULT, can_manage_assignments=DEFAULT, can_collect_members=DEFAULT,
        allow_desktop_collection=DEFAULT, allow_mobile_collection=DEFAULT, allow_photo_sync=DEFAULT,
        pin_hash=NULL, pin_locked_until=NULL, pin_failed_attempts=0, permission_version=s.permission_version+1
        WHERE s.society_id=org AND s.id=ANY(targets) AND s.role IN ('manager','credit_officer');
      GET DIAGNOSTICS matched=ROW_COUNT;

      DELETE FROM vidyanidhi.staff_permissions p WHERE p.society_id=org AND p.staff_id=ANY(targets);
      INSERT INTO vidyanidhi.staff_permissions(society_id,staff_id,key,granted_by)
        SELECT s.society_id,s.id,d.key,actor FROM vidyanidhi.staff_accounts s
        JOIN vidyanidhi.role_permission_defaults d ON d.role=s.role
        WHERE s.society_id=org AND s.id=ANY(targets) AND s.enabled;
      DELETE FROM vidyanidhi.staff_sessions ss WHERE ss.society_id=org AND ss.staff_id=ANY(targets);
    END IF;

    IF matched<>cardinality(targets) THEN
      RAISE EXCEPTION 'Reset selection changed' USING ERRCODE='22023';
    END IF;
    INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
      SELECT org,actor,CASE kind WHEN 'members' THEN 'member_factory_reset' ELSE 'officer_factory_reset' END,id::text
      FROM unnest(targets) AS selected(id);
    RETURN matched;
  END;
  $reset$;
  REVOKE ALL ON FUNCTION vidyanidhi.factory_reset(bigint,bigint,text,text,text,bigint[]) FROM PUBLIC;
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (83);
END;
$migration$;
COMMIT;
