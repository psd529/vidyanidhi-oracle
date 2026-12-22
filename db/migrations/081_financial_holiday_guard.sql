BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM vidyanidhi.schema_migrations WHERE version=81) THEN RETURN; END IF;

  CREATE FUNCTION vidyanidhi.guard_financial_holiday() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $guard$
  DECLARE business_date date;
  BEGIN
    IF TG_TABLE_NAME='disbursed_loans' THEN
      business_date:=NEW.disbursed_on;
    ELSE
      business_date:=NEW.entry_day;
      IF TG_OP='UPDATE' THEN
        IF NEW.entry_day=OLD.entry_day AND
           NOT (OLD.status='pending' AND NEW.status='posted') THEN
          RETURN NEW;
        END IF;
      END IF;
    END IF;
    PERFORM vidyanidhi.lock_cash_day(NEW.society_id);
    IF vidyanidhi.closed_day(NEW.society_id,business_date) THEN
      RAISE EXCEPTION 'শুক্রবার বা ঘোষিত ছুটিতে আর্থিক এন্ট্রি করা যাবে না (Office holiday)' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END; $guard$;

  CREATE TRIGGER no_holiday_disbursement BEFORE INSERT ON vidyanidhi.disbursed_loans
    FOR EACH ROW EXECUTE FUNCTION vidyanidhi.guard_financial_holiday();
  CREATE TRIGGER no_holiday_expense BEFORE INSERT OR UPDATE OF entry_day,status ON vidyanidhi.expense_vouchers
    FOR EACH ROW EXECUTE FUNCTION vidyanidhi.guard_financial_holiday();

  -- Check the requested date before the business-date validation in the
  -- existing disbursement function. Keep all its accounting rules intact.
  DECLARE original text; patched text;
  BEGIN
    original:=pg_get_functiondef('vidyanidhi.disburse_loan(bigint,bigint,bigint,date,boolean)'::regprocedure);
    patched:=replace(original,
      'IF p_day IS DISTINCT FROM current_business_day THEN',
      'IF vidyanidhi.closed_day(p_society,p_day) THEN RAISE EXCEPTION ''শুক্রবার বা ঘোষিত ছুটিতে ঋণ বিতরণ করা যাবে না (Office holiday)'' USING ERRCODE=''23514''; END IF; IF p_day IS DISTINCT FROM current_business_day THEN');
    IF original=patched THEN RAISE EXCEPTION 'Unexpected disbursement date guard'; END IF;
    EXECUTE patched;
  END;
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (81);
END;
$migration$;
COMMIT;
