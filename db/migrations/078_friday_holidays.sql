BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM vidyanidhi.schema_migrations WHERE version=78) THEN RETURN; END IF;
  CREATE FUNCTION vidyanidhi.closed_day(org bigint,d date) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog,vidyanidhi AS $closed$
    SELECT extract(isodow from d)=5 OR EXISTS(SELECT FROM vidyanidhi.calendar_days WHERE society_id=org AND day=d AND closed);
  $closed$;
  CREATE FUNCTION vidyanidhi.block_holiday_collection() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $guard$
  BEGIN
    PERFORM vidyanidhi.lock_cash_day(NEW.society_id);
    IF vidyanidhi.closed_day(NEW.society_id,(NEW.recorded_at AT TIME ZONE 'Asia/Dhaka')::date) THEN
      RAISE EXCEPTION 'Office holiday' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END; $guard$;
  CREATE TRIGGER no_holiday_collection BEFORE INSERT ON vidyanidhi.member_collections FOR EACH ROW EXECUTE FUNCTION vidyanidhi.block_holiday_collection();
  CREATE FUNCTION vidyanidhi.shift_unpaid(org bigint,from_day date) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $move$
  DECLARE item record; prev date; app bigint; candidate date; ids integer[]; dates date[]; n int;
  BEGIN
    FOR app IN SELECT DISTINCT x.application_id FROM vidyanidhi.loan_installments x JOIN vidyanidhi.disbursed_loans d USING(society_id,application_id)
        WHERE x.society_id=org AND x.due_on>=from_day AND d.settled_at IS NULL AND vidyanidhi.closed_day(org,x.due_on) ORDER BY 1 LOOP
      prev:=NULL; ids:='{}'; dates:='{}';
      FOR item IN SELECT * FROM (
        SELECT i.*,sum(i.principal_bdt+i.profit_bdt) OVER(ORDER BY i.installment_no) AS cumulative
        FROM vidyanidhi.loan_installments i WHERE i.society_id=org AND i.application_id=app) x
        WHERE due_on>=from_day AND cumulative>coalesce((SELECT sum(p.amount_bdt) FROM vidyanidhi.loan_receipt_postings p WHERE p.society_id=org AND p.application_id=app AND p.purpose='repayment'),0)
        ORDER BY installment_no LOOP
        candidate:=greatest(item.due_on,prev+1);
        WHILE vidyanidhi.closed_day(org,candidate) LOOP candidate:=candidate+1; END LOOP;
        IF candidate<>item.due_on THEN ids:=array_append(ids,item.installment_no); dates:=array_append(dates,candidate); END IF;
        prev:=candidate;
      END LOOP;
      FOR n IN REVERSE cardinality(ids)..1 LOOP
        UPDATE vidyanidhi.loan_installments SET due_on=dates[n] WHERE society_id=org AND application_id=app AND installment_no=ids[n];
      END LOOP;
    END LOOP;
  END; $move$;
  CREATE FUNCTION vidyanidhi.calendar_change() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $calendar$
  BEGIN
    PERFORM vidyanidhi.require_admin(NEW.society_id,NEW.changed_by);
    PERFORM vidyanidhi.lock_cash_day(NEW.society_id);
    IF extract(isodow from NEW.day)=5 THEN RAISE EXCEPTION 'Friday is reserved' USING ERRCODE='23514'; END IF;
    IF NEW.closed AND NEW.day>=(now() AT TIME ZONE 'Asia/Dhaka')::date THEN PERFORM vidyanidhi.shift_unpaid(NEW.society_id,NEW.day); END IF;
    RETURN NEW;
  END; $calendar$;
  CREATE TRIGGER calendar_shift AFTER INSERT OR UPDATE ON vidyanidhi.calendar_days FOR EACH ROW EXECUTE FUNCTION vidyanidhi.calendar_change();
  REVOKE ALL ON FUNCTION vidyanidhi.shift_unpaid(bigint,date) FROM PUBLIC;
  PERFORM vidyanidhi.shift_unpaid(id,(now() AT TIME ZONE 'Asia/Dhaka')::date) FROM vidyanidhi.societies;
  -- Preserve the deployed principal, insurance and journal calculations. Replace only the two date predicates.
  DECLARE src text; changed text;
  BEGIN
    src:=pg_get_functiondef('vidyanidhi.disburse_loan(bigint,bigint,bigint,date,boolean)'::regprocedure);
    changed:=replace(src,'WHERE c.society_id=p_society AND c.day=g.d::date AND c.closed)) AS due_on',
      'WHERE c.society_id=p_society AND c.day=g.d::date AND c.closed) AND extract(isodow from g.d)<>5) AS due_on');
    IF changed=src THEN RAISE EXCEPTION 'Unexpected disbursement calendar'; END IF;
    src:=replace(changed,'WHERE c.society_id=p_society AND c.day=s.target AND c.closed)',
      'WHERE c.society_id=p_society AND c.day=s.target AND c.closed) AND extract(isodow from s.target)<>5');
    IF changed=src THEN RAISE EXCEPTION 'Unexpected daily calendar'; END IF;
    EXECUTE src;
  END;
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (78);
END;
$migration$;
COMMIT;

