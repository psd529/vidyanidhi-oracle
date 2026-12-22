BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM vidyanidhi.schema_migrations WHERE version=79) THEN RETURN; END IF;
  ALTER TABLE vidyanidhi.societies ADD COLUMN admission_fee_bdt numeric NOT NULL DEFAULT 50 CHECK(admission_fee_bdt>0 AND admission_fee_bdt<1000000 AND admission_fee_bdt=round(admission_fee_bdt,2));
  ALTER TABLE vidyanidhi.members ADD COLUMN admission_fee_due_bdt numeric, ADD COLUMN admission_fee_journal_id bigint,
    ADD FOREIGN KEY(society_id,admission_fee_journal_id) REFERENCES vidyanidhi.journal_entries(society_id,id);
  CREATE TABLE vidyanidhi.admission_fee_postings(
    society_id bigint NOT NULL,member_id bigint NOT NULL,journal_id bigint NOT NULL,request_id uuid NOT NULL,
    posted_by bigint NOT NULL,reversed_journal_id bigint,reverse_id uuid,
    PRIMARY KEY(society_id,journal_id),UNIQUE(society_id,request_id),UNIQUE(society_id,reverse_id),
    FOREIGN KEY(society_id,member_id) REFERENCES vidyanidhi.members(society_id,id),
    FOREIGN KEY(society_id,journal_id) REFERENCES vidyanidhi.journal_entries(society_id,id),
    FOREIGN KEY(society_id,reversed_journal_id) REFERENCES vidyanidhi.journal_entries(society_id,id));
  CREATE UNIQUE INDEX one_active_admission ON vidyanidhi.admission_fee_postings(society_id,member_id) WHERE reversed_journal_id IS NULL;
  CREATE FUNCTION vidyanidhi.capture_fee() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $capture$
  BEGIN
    SELECT admission_fee_bdt INTO NEW.admission_fee_due_bdt FROM vidyanidhi.societies WHERE id=NEW.society_id FOR SHARE;
    RETURN NEW;
  END; $capture$;
  CREATE TRIGGER member_fee BEFORE INSERT ON vidyanidhi.members FOR EACH ROW EXECUTE FUNCTION vidyanidhi.capture_fee();
  CREATE FUNCTION vidyanidhi.require_paid_fee() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $loan$
  BEGIN
    IF EXISTS(SELECT FROM vidyanidhi.members WHERE society_id=NEW.society_id AND id=NEW.member_id AND admission_fee_due_bdt IS NOT NULL AND admission_fee_journal_id IS NULL FOR SHARE) THEN
      RAISE EXCEPTION 'Admission fee pending' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END; $loan$;
  CREATE TRIGGER loan_fee BEFORE INSERT ON vidyanidhi.loan_applications FOR EACH ROW EXECUTE FUNCTION vidyanidhi.require_paid_fee();
  CREATE FUNCTION vidyanidhi.post_admission_fee(org bigint,actor bigint,mid bigint,req uuid,undo boolean DEFAULT false)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $fee$
  DECLARE m vidyanidhi.members%ROWTYPE; j bigint;
  BEGIN
    IF undo THEN PERFORM vidyanidhi.require_admin(org,actor);
    ELSIF NOT vidyanidhi.has_permission(org,actor,'collection.entry') THEN RAISE insufficient_privilege; END IF;
    PERFORM vidyanidhi.lock_cash_day(org);
    SELECT * INTO m FROM vidyanidhi.members WHERE society_id=org AND id=mid FOR UPDATE;
    IF NOT FOUND OR m.admission_fee_due_bdt IS NULL OR req IS NULL THEN RAISE invalid_parameter_value; END IF;
    IF NOT EXISTS(SELECT FROM vidyanidhi.staff_accounts WHERE society_id=org AND id=actor AND role='admin') AND m.registered_by IS DISTINCT FROM actor AND NOT EXISTS(SELECT FROM vidyanidhi.member_assignments WHERE society_id=org AND member_id=mid AND released_at IS NULL AND officer_id=actor) THEN RAISE insufficient_privilege; END IF;
    SELECT CASE WHEN undo THEN reversed_journal_id ELSE journal_id END INTO j FROM vidyanidhi.admission_fee_postings WHERE society_id=org AND member_id=mid AND (CASE WHEN undo THEN reverse_id ELSE request_id END)=req;
    IF FOUND THEN RETURN j; END IF;
    IF undo THEN
      IF m.admission_fee_journal_id IS NULL OR EXISTS(SELECT FROM vidyanidhi.admission_fee_postings WHERE society_id=org AND journal_id=m.admission_fee_journal_id AND posted_by=actor) THEN RAISE insufficient_privilege; END IF;
      j:=vidyanidhi.control_journal(org,actor,'ভর্তি ফি সংশোধন · '||m.member_number,'admission_fee_income','cash_on_hand',m.admission_fee_due_bdt);
      UPDATE vidyanidhi.admission_fee_postings SET reversed_journal_id=j,reverse_id=req WHERE society_id=org AND journal_id=m.admission_fee_journal_id;
    ELSE
      IF m.status<>'active' OR m.admission_fee_journal_id IS NOT NULL OR vidyanidhi.closed_day(org,(now() AT TIME ZONE 'Asia/Dhaka')::date) THEN RAISE invalid_parameter_value; END IF;
      j:=vidyanidhi.control_journal(org,actor,'ভর্তি ফি · '||m.member_number,'cash_on_hand','admission_fee_income',m.admission_fee_due_bdt);
      INSERT INTO vidyanidhi.admission_fee_postings(society_id,member_id,journal_id,request_id,posted_by) VALUES(org,mid,j,req,actor);
    END IF;
    UPDATE vidyanidhi.members SET admission_fee_journal_id=CASE WHEN NOT undo THEN j END WHERE society_id=org AND id=mid;
    RETURN j;
  END; $fee$;
  REVOKE ALL ON FUNCTION vidyanidhi.post_admission_fee(bigint,bigint,bigint,uuid,boolean) FROM PUBLIC;
  CREATE FUNCTION vidyanidhi.registration_fee() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $registration$
  BEGIN
    IF current_setting('vidyanidhi.pay_registration_fee',true)='yes' THEN
      PERFORM vidyanidhi.post_admission_fee(NEW.society_id,NEW.registered_by,NEW.id,gen_random_uuid());
    END IF;
    RETURN NULL;
  END; $registration$;
  CREATE CONSTRAINT TRIGGER registration_fee AFTER INSERT ON vidyanidhi.members DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION vidyanidhi.registration_fee();
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (79);
END;
$migration$;
COMMIT;

