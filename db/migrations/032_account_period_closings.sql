BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=32) THEN RETURN; END IF;
  CREATE TABLE vidyanidhi.account_period_closings (
    society_id bigint NOT NULL,
    period_kind text NOT NULL CHECK (period_kind IN ('month','year')),
    starts_on date NOT NULL,
    ends_before date NOT NULL CHECK (ends_before>starts_on),
    closed_by bigint NOT NULL,
    closed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(society_id,period_kind,starts_on),
    FOREIGN KEY(society_id,closed_by) REFERENCES vidyanidhi.staff_accounts(society_id,id)
  );
  CREATE TRIGGER accounting_period_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON vidyanidhi.account_period_closings
    FOR EACH STATEMENT EXECUTE FUNCTION vidyanidhi.audit_append_only();

  CREATE FUNCTION vidyanidhi.close_account_period(sid bigint,aid bigint,kind text,first_day date)
  RETURNS date LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $close$
  DECLARE
    until_day date;
    last_cash_activity date;
    last_cash_close date;
  BEGIN
    PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=sid AND id=aid AND enabled
      AND NOT password_change_required AND role='admin' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
    IF first_day IS NULL OR extract(day FROM first_day)<>1 OR kind IS NULL OR kind NOT IN ('month','year')
       OR (kind='year' AND extract(month FROM first_day)<>7) THEN
      RAISE EXCEPTION 'Invalid accounting period' USING ERRCODE='22023';
    END IF;
    until_day := (first_day + CASE WHEN kind='month' THEN interval '1 month' ELSE interval '1 year' END)::date;
    IF until_day>(clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date THEN
      RAISE EXCEPTION 'Period has not ended' USING ERRCODE='23514';
    END IF;
    PERFORM vidyanidhi.lock_cash_day(sid);
    IF EXISTS(SELECT 1 FROM vidyanidhi.account_period_closings WHERE society_id=sid AND period_kind=kind AND starts_on=first_day) THEN RETURN first_day; END IF;
    IF kind='year' AND (SELECT count(*) FROM vidyanidhi.account_period_closings WHERE society_id=sid
      AND period_kind='month' AND starts_on>=first_day AND starts_on<until_day)<>12 THEN
        RAISE EXCEPTION 'All fiscal months must be closed' USING ERRCODE='23514';
    END IF;
    IF EXISTS (SELECT 1 FROM vidyanidhi.member_collections c WHERE c.society_id=sid
         AND (c.recorded_at AT TIME ZONE 'Asia/Dhaka')::date>=first_day
         AND (c.recorded_at AT TIME ZONE 'Asia/Dhaka')::date<until_day
         AND NOT EXISTS(SELECT 1 FROM vidyanidhi.journal_entries j WHERE (j.society_id,j.collection_id)=(c.society_id,c.id) AND j.posted_at IS NOT NULL))
       OR EXISTS(SELECT 1 FROM vidyanidhi.journal_entries j WHERE j.society_id=sid AND j.entry_day>=first_day
         AND j.entry_day<until_day AND j.posted_at IS NULL) THEN
        RAISE EXCEPTION 'Period has unposted entries' USING ERRCODE='23514';
    END IF;
    SELECT max(j.entry_day) INTO last_cash_activity FROM vidyanidhi.journal_entries j
      JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id)
      WHERE j.society_id=sid AND j.posted_at IS NOT NULL AND j.entry_day>=first_day AND j.entry_day<until_day AND l.account_code='cash_on_hand';
    SELECT max(business_day) INTO last_cash_close FROM vidyanidhi.cash_closings WHERE society_id=sid AND business_day<until_day;
    IF last_cash_activity IS NOT NULL AND (last_cash_close IS NULL OR last_cash_close<last_cash_activity) THEN
      RAISE EXCEPTION 'Cash activity has not been reconciled' USING ERRCODE='23514';
    END IF;
    INSERT INTO vidyanidhi.account_period_closings(society_id,period_kind,starts_on,ends_before,closed_by)
      VALUES(sid,kind,first_day,until_day,aid);
    RETURN first_day;
  END;
  $close$;

  CREATE FUNCTION vidyanidhi.reject_closed_account_period() RETURNS trigger
    LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $check$
  DECLARE affected_day date;
  BEGIN
    IF TG_TABLE_NAME='member_collections' THEN
      affected_day := (NEW.recorded_at AT TIME ZONE 'Asia/Dhaka')::date;
    ELSE
      affected_day := NEW.entry_day;
    END IF;
    PERFORM vidyanidhi.lock_cash_day(NEW.society_id);
    IF EXISTS(SELECT 1 FROM vidyanidhi.account_period_closings WHERE society_id=NEW.society_id AND
        affected_day>=starts_on AND affected_day<ends_before) THEN
      RAISE EXCEPTION 'Accounting period is closed' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END;
  $check$;
  CREATE TRIGGER period_before_journal_post BEFORE UPDATE ON vidyanidhi.journal_entries
    FOR EACH ROW WHEN (OLD.posted_at IS NULL AND NEW.posted_at IS NOT NULL) EXECUTE FUNCTION vidyanidhi.reject_closed_account_period();
  CREATE TRIGGER period_before_journal_insert BEFORE INSERT ON vidyanidhi.journal_entries
    FOR EACH ROW EXECUTE FUNCTION vidyanidhi.reject_closed_account_period();
  CREATE TRIGGER period_before_collection BEFORE INSERT ON vidyanidhi.member_collections
    FOR EACH ROW EXECUTE FUNCTION vidyanidhi.reject_closed_account_period();
  REVOKE ALL ON FUNCTION vidyanidhi.close_account_period(bigint,bigint,text,date) FROM PUBLIC;
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (32);
END;
$migration$;
COMMIT;
