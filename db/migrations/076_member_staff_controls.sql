BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM vidyanidhi.schema_migrations WHERE version=76) THEN RETURN; END IF;
  CREATE TABLE vidyanidhi.member_change_log(
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,society_id bigint NOT NULL,
    actor_id bigint NOT NULL,member_id bigint NOT NULL,fields text[] NOT NULL,
    event_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY(society_id,actor_id) REFERENCES vidyanidhi.staff_accounts(society_id,id));
  CREATE TRIGGER member_changes_immutable BEFORE UPDATE OR DELETE ON vidyanidhi.member_change_log
    FOR EACH STATEMENT EXECUTE FUNCTION vidyanidhi.audit_append_only();
  CREATE FUNCTION vidyanidhi.member_edit_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $guard$
  DECLARE actor bigint; changed text[];
  BEGIN
    IF OLD.member_number IS DISTINCT FROM NEW.member_number THEN
      RAISE EXCEPTION 'Immutable member number' USING ERRCODE='23514';
    END IF;
    actor:=nullif(current_setting('vidyanidhi.member_editor',true),'')::bigint;
    IF actor IS NOT NULL THEN
      PERFORM vidyanidhi.require_admin(OLD.society_id,actor);
      SELECT array_agg(key ORDER BY key) INTO changed FROM jsonb_each(to_jsonb(NEW)) WHERE value IS DISTINCT FROM to_jsonb(OLD)->key;
      IF changed IS NOT NULL THEN
        INSERT INTO vidyanidhi.member_change_log(society_id,actor_id,member_id,fields) VALUES(OLD.society_id,actor,OLD.id,changed);
      END IF;
    END IF;
    RETURN NEW;
  END; $guard$;
  CREATE TRIGGER immutable_member_number BEFORE UPDATE ON vidyanidhi.members FOR EACH ROW EXECUTE FUNCTION vidyanidhi.member_edit_guard();
  CREATE FUNCTION vidyanidhi.retire_officer(org bigint,actor bigint,staff bigint,replacement bigint)
    RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $retire$
  DECLARE replacement_role text; ts timestamptz;
  BEGIN
    PERFORM vidyanidhi.require_admin(org,actor);
    IF staff=actor OR replacement=staff THEN RETURN false; END IF;
    PERFORM id FROM vidyanidhi.staff_accounts WHERE society_id=org AND id IN(staff,replacement) ORDER BY id FOR UPDATE;
    IF NOT EXISTS(SELECT FROM vidyanidhi.staff_accounts WHERE society_id=org AND id=staff AND enabled AND role IN('manager','credit_officer')) THEN RETURN false; END IF;
    SELECT role INTO replacement_role FROM vidyanidhi.staff_accounts WHERE society_id=org AND id=replacement AND enabled AND NOT password_change_required AND role IN('manager','credit_officer');
    IF replacement_role IS NULL AND EXISTS(SELECT FROM vidyanidhi.member_assignments WHERE society_id=org AND officer_id=staff AND released_at IS NULL) THEN RETURN false; END IF;
    IF EXISTS(SELECT FROM vidyanidhi.member_collections c JOIN vidyanidhi.member_assignments m ON m.society_id=c.society_id AND m.id=c.assignment_id
      WHERE c.society_id=org AND (m.officer_id=staff OR c.recorded_by=staff) AND NOT EXISTS(SELECT FROM vidyanidhi.journal_entries j WHERE j.society_id=org AND j.collection_id=c.id AND j.posted_at IS NOT NULL)) THEN RETURN false; END IF;
    ts:=clock_timestamp();
    WITH released AS (UPDATE vidyanidhi.member_assignments SET released_at=ts WHERE society_id=org AND officer_id=staff AND released_at IS NULL RETURNING member_id)
    INSERT INTO vidyanidhi.member_assignments(society_id,member_id,officer_id,assigned_at,assigned_role)
      SELECT org,member_id,replacement,ts,replacement_role FROM released;
    UPDATE vidyanidhi.staff_accounts SET supervising_manager_id=CASE WHEN replacement_role='manager' THEN replacement END WHERE society_id=org AND supervising_manager_id=staff;
    UPDATE vidyanidhi.staff_accounts SET enabled=false,pin_hash=NULL,pin_locked_until=NULL,pin_failed_attempts=0 WHERE society_id=org AND id=staff;
    DELETE FROM vidyanidhi.staff_sessions WHERE society_id=org AND staff_id=staff;
    INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target) VALUES(org,actor,'officer_disabled',staff::text||':replacement:'||coalesce(replacement::text,'none'));
    RETURN true;
  END; $retire$;
  REVOKE ALL ON FUNCTION vidyanidhi.retire_officer(bigint,bigint,bigint,bigint) FROM PUBLIC;
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (76);
END;
$migration$;
COMMIT;

