BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 14) THEN RETURN; END IF;
    CREATE TABLE vidyanidhi.savings_withdrawals (
        society_id bigint NOT NULL,
        request_id uuid NOT NULL,
        account_id bigint NOT NULL,
        journal_id bigint NOT NULL,
        amount_bdt numeric NOT NULL CHECK (amount_bdt > 0 AND amount_bdt = round(amount_bdt,2)),
        reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 200),
        PRIMARY KEY (society_id,request_id),
        UNIQUE (society_id,journal_id),
        FOREIGN KEY (society_id,account_id) REFERENCES vidyanidhi.savings_accounts(society_id,id),
        FOREIGN KEY (society_id,journal_id) REFERENCES vidyanidhi.journal_entries(society_id,id)
    );
    CREATE INDEX savings_withdrawals_by_account ON vidyanidhi.savings_withdrawals(society_id,account_id);
    CREATE FUNCTION vidyanidhi.post_savings_withdrawal(p_society bigint,p_admin bigint,p_member bigint,
        p_account bigint,p_request uuid,p_day date,p_amount numeric,p_reason text) RETURNS bigint
    LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $withdraw$
    DECLARE
        previous vidyanidhi.savings_withdrawals%ROWTYPE;
        available numeric;
        member_balance numeric;
        cash_balance numeric;
        reserve numeric;
        journal bigint;
    BEGIN
        IF p_request IS NULL OR p_amount IS NULL OR p_amount <= 0 OR p_amount >= 1000000000000
            OR p_amount <> round(p_amount,2) OR p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 1 AND 200
            THEN RAISE EXCEPTION 'Invalid withdrawal' USING ERRCODE='22023'; END IF;
        PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_admin AND role='admin'
            AND enabled AND NOT password_change_required FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Withdrawal not permitted' USING ERRCODE='42501'; END IF;
        PERFORM vidyanidhi.lock_cash_day(p_society);
        PERFORM 1 FROM vidyanidhi.savings_accounts WHERE society_id=p_society AND id=p_account AND member_id=p_member;
        IF NOT FOUND THEN RAISE EXCEPTION 'Savings account not found for member' USING ERRCODE='22023'; END IF;
        SELECT * INTO previous FROM vidyanidhi.savings_withdrawals WHERE society_id=p_society AND request_id=p_request;
        IF FOUND THEN
            IF previous.account_id=p_account AND previous.amount_bdt=p_amount AND previous.reason=btrim(p_reason)
                AND EXISTS (SELECT 1 FROM vidyanidhi.journal_entries j WHERE (j.society_id,j.id)=(previous.society_id,previous.journal_id)
                    AND j.entry_day=p_day AND j.created_by=p_admin)
                THEN RETURN previous.journal_id; END IF;
            RAISE EXCEPTION 'Withdrawal reference already used' USING ERRCODE='23505';
        END IF;
        IF p_day IS DISTINCT FROM (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date
            OR NOT EXISTS (SELECT 1 FROM vidyanidhi.savings_accounts WHERE society_id=p_society AND id=p_account AND closed_at IS NULL)
            THEN RAISE EXCEPTION 'Open account and current business date required' USING ERRCODE='22023'; END IF;

        WITH deposits AS (
            SELECT s.id,coalesce(sum(l.amount_bdt),0) AS total FROM vidyanidhi.savings_accounts s
            LEFT JOIN vidyanidhi.savings_receipt_postings p ON (p.society_id,p.savings_account_id)=(s.society_id,s.id)
            LEFT JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(p.society_id,p.journal_id) AND j.posted_at IS NOT NULL
            LEFT JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id)
                AND l.side='credit' AND l.account_code='member_savings_payable'
            WHERE s.society_id=p_society AND s.member_id=p_member GROUP BY s.id
        ), balances AS (
            SELECT d.id,d.total-coalesce((SELECT sum(w.amount_bdt) FROM vidyanidhi.savings_withdrawals w
                WHERE w.society_id=p_society AND w.account_id=d.id),0) AS balance FROM deposits d
        )
        SELECT coalesce(sum(balance) FILTER (WHERE id=p_account),0),coalesce(sum(balance),0)
            INTO available,member_balance FROM balances;
        IF p_amount > available THEN RAISE EXCEPTION 'Insufficient savings balance' USING ERRCODE='P0001'; END IF;
        SELECT coalesce(max(ceil(principal_bdt*15)/100),0) INTO reserve FROM vidyanidhi.disbursed_loans
            WHERE society_id=p_society AND member_id=p_member AND settled_at IS NULL;
        IF member_balance-p_amount < reserve THEN RAISE EXCEPTION 'Savings reserve would be breached' USING ERRCODE='P0002'; END IF;
        SELECT coalesce(sum(CASE WHEN l.side='debit' THEN l.amount_bdt ELSE -l.amount_bdt END),0)
            INTO cash_balance FROM vidyanidhi.journal_lines l
            JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(l.society_id,l.journal_id)
            WHERE l.society_id=p_society AND l.account_code='cash_on_hand' AND j.posted_at IS NOT NULL AND j.entry_day<=p_day;
        IF p_amount > cash_balance THEN RAISE EXCEPTION 'Insufficient cash' USING ERRCODE='P0003'; END IF;
        INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
            VALUES (p_society,p_day,'সঞ্চয় উত্তোলন · ' || btrim(p_reason),p_admin) RETURNING id INTO journal;
        INSERT INTO vidyanidhi.journal_lines(society_id,journal_id,line_number,account_code,side,amount_bdt) VALUES
            (p_society,journal,1,'member_savings_payable','debit',p_amount),
            (p_society,journal,2,'cash_on_hand','credit',p_amount);
        UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE society_id=p_society AND id=journal;
        INSERT INTO vidyanidhi.savings_withdrawals(society_id,request_id,account_id,journal_id,amount_bdt,reason)
            VALUES (p_society,p_request,p_account,journal,p_amount,btrim(p_reason));
        RETURN journal;
    END;
    $withdraw$;
    REVOKE ALL ON FUNCTION vidyanidhi.post_savings_withdrawal(bigint,bigint,bigint,bigint,uuid,date,numeric,text) FROM PUBLIC;
    REVOKE ALL ON TABLE vidyanidhi.savings_withdrawals FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (14);
END;
$migration$;
COMMIT;
