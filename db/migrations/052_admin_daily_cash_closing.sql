BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 52) THEN
        RETURN;
    END IF;

    CREATE OR REPLACE FUNCTION vidyanidhi.close_cash_day(p_society bigint, p_actor bigint, p_day date, p_counted numeric)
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
          AND enabled AND NOT password_change_required AND role IN ('admin','manager') FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Cash closing permission required' USING ERRCODE = '42501'; END IF;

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

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (52);
END;
$migration$;
COMMIT;
