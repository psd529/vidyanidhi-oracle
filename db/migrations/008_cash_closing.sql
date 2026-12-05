BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 8) THEN RETURN; END IF;

    CREATE TABLE vidyanidhi.cash_closings (
        society_id bigint NOT NULL REFERENCES vidyanidhi.societies(id),
        business_day date NOT NULL,
        expected_bdt numeric NOT NULL CHECK (expected_bdt >= 0 AND expected_bdt = round(expected_bdt, 2)),
        counted_bdt numeric NOT NULL CHECK (counted_bdt = expected_bdt),
        closed_by bigint NOT NULL,
        closed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (society_id, business_day),
        FOREIGN KEY (society_id, closed_by) REFERENCES vidyanidhi.staff_accounts(society_id, id)
    );

    CREATE FUNCTION vidyanidhi.lock_cash_day(p_society bigint) RETURNS void
    LANGUAGE sql SET search_path = pg_catalog AS $lock$
        SELECT pg_advisory_xact_lock(hashtextextended('vidyanidhi:cash_day:' || p_society, 0))
    $lock$;

    CREATE FUNCTION vidyanidhi.reject_closed_cash_day() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $check$
    DECLARE affected_day date;
    BEGIN
        IF TG_TABLE_NAME = 'journal_entries' THEN
            affected_day := NEW.entry_day;
        ELSE
            affected_day := (NEW.recorded_at AT TIME ZONE 'Asia/Dhaka')::date;
        END IF;
        PERFORM vidyanidhi.lock_cash_day(NEW.society_id);
        IF EXISTS (SELECT 1 FROM vidyanidhi.cash_closings
            WHERE society_id = NEW.society_id AND business_day >= affected_day) THEN
            RAISE EXCEPTION 'This business day is already closed' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END;
    $check$;

    CREATE TRIGGER cash_day_before_journal_post BEFORE UPDATE ON vidyanidhi.journal_entries
        FOR EACH ROW WHEN (OLD.posted_at IS NULL AND NEW.posted_at IS NOT NULL)
        EXECUTE FUNCTION vidyanidhi.reject_closed_cash_day();
    CREATE TRIGGER cash_day_before_collection BEFORE INSERT ON vidyanidhi.member_collections
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.reject_closed_cash_day();

    CREATE FUNCTION vidyanidhi.prevent_cash_closing_changes() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $immutable$
    BEGIN
        RAISE EXCEPTION 'A finalized cash closing is immutable' USING ERRCODE = '23514';
    END;
    $immutable$;
    CREATE TRIGGER cash_closing_immutable BEFORE UPDATE OR DELETE ON vidyanidhi.cash_closings
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.prevent_cash_closing_changes();

    CREATE FUNCTION vidyanidhi.close_cash_day(p_society bigint, p_actor bigint, p_day date, p_counted numeric)
    RETURNS date LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $close$
    DECLARE
        latest_day date;
        expected numeric;
        previous_count numeric;
    BEGIN
        IF p_day IS NULL OR NOT isfinite(p_day) OR p_day > (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date
           OR p_counted IS NULL OR p_counted < 0 OR p_counted >= 1000000000000
           OR p_counted <> round(p_counted, 2) THEN
            RAISE EXCEPTION 'Invalid business day or counted cash' USING ERRCODE = '22023';
        END IF;
        PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id = p_society AND id = p_actor
          AND enabled AND NOT password_change_required AND role = 'manager' FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Only a manager can close the cash day' USING ERRCODE = '42501'; END IF;

        PERFORM vidyanidhi.lock_cash_day(p_society);
        SELECT counted_bdt INTO previous_count FROM vidyanidhi.cash_closings
        WHERE society_id = p_society AND business_day = p_day;
        IF FOUND THEN
            IF previous_count = p_counted THEN RETURN p_day; END IF;
            RAISE EXCEPTION 'The day has already been closed with a different count' USING ERRCODE = '23505';
        END IF;

        SELECT max(business_day) INTO latest_day FROM vidyanidhi.cash_closings WHERE society_id = p_society;
        IF latest_day >= p_day THEN RAISE EXCEPTION 'The day predates a completed closing' USING ERRCODE = '23505'; END IF;

        IF EXISTS (SELECT 1 FROM vidyanidhi.member_collections c WHERE c.society_id = p_society
          AND c.recorded_at < ((p_day + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')
          AND NOT EXISTS (SELECT 1 FROM vidyanidhi.journal_entries j WHERE j.society_id = c.society_id
            AND j.collection_id = c.id AND j.posted_at IS NOT NULL AND j.entry_day <= p_day)) THEN
            RAISE EXCEPTION 'Receipts are still waiting to post' USING ERRCODE = '55000';
        END IF;

        SELECT coalesce(sum(CASE WHEN l.side = 'debit' THEN l.amount_bdt ELSE -l.amount_bdt END), 0)
        INTO expected FROM vidyanidhi.journal_entries j
        JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id) = (j.society_id,j.id)
        WHERE j.society_id = p_society AND j.posted_at IS NOT NULL AND j.entry_day <= p_day AND l.account_code = 'cash_on_hand';
        IF expected <> p_counted THEN
            RAISE EXCEPTION 'Counted cash does not match the cashbook' USING ERRCODE = '23514';
        END IF;
        INSERT INTO vidyanidhi.cash_closings (society_id,business_day,expected_bdt,counted_bdt,closed_by)
        VALUES (p_society,p_day,expected,p_counted,p_actor);
        RETURN p_day;
    END;
    $close$;

    REVOKE ALL ON FUNCTION vidyanidhi.lock_cash_day(bigint) FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.reject_closed_cash_day() FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.prevent_cash_closing_changes() FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.close_cash_day(bigint,bigint,date,numeric) FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (8);
END;
$migration$;
COMMIT;
