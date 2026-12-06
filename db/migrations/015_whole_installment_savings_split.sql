BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 15) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.loan_receipt_postings DROP CONSTRAINT loan_receipt_postings_amount_bdt_check;
    ALTER TABLE vidyanidhi.loan_receipt_postings ADD CHECK (
        amount_bdt >= 0 AND (purpose='repayment' OR amount_bdt>0) AND amount_bdt=round(amount_bdt,2)
    );
    DROP FUNCTION vidyanidhi.post_loan_receipt(bigint,bigint,bigint,bigint,text);
    CREATE FUNCTION vidyanidhi.post_loan_receipt(p_society bigint, p_actor bigint, p_application bigint,
        p_receipt bigint, p_purpose text, p_savings_account bigint DEFAULT NULL) RETURNS bigint
    LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $posting$
    DECLARE
        loan vidyanidhi.disbursed_loans%ROWTYPE;
        previous vidyanidhi.loan_receipt_postings%ROWTYPE;
        receipt_amount numeric;
        receipt_day date;
        already_paid numeric;
        balance numeric;
        installment_amount numeric;
        loan_amount numeric;
        savings_amount numeric;
        prior_savings_account bigint;
        principal_paid numeric;
        journal bigint;
    BEGIN
        -- Match savings: take the staff and receipt locks before taking the cash-day lock.
        PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_actor
          AND enabled AND NOT password_change_required AND role='manager' FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Posting not permitted' USING ERRCODE='42501'; END IF;
        IF p_purpose IS NULL OR p_purpose NOT IN ('repayment','fund')
            THEN RAISE EXCEPTION 'Unknown payment purpose' USING ERRCODE='22023'; END IF;
        SELECT * INTO loan FROM vidyanidhi.disbursed_loans WHERE society_id=p_society AND application_id=p_application;
        IF NOT FOUND THEN RAISE EXCEPTION 'Loan not found' USING ERRCODE='22023'; END IF;
        SELECT c.amount_bdt,(c.recorded_at AT TIME ZONE 'Asia/Dhaka')::date INTO receipt_amount,receipt_day
            FROM vidyanidhi.member_collections c JOIN vidyanidhi.member_assignments a
            ON (a.society_id,a.id)=(c.society_id,c.assignment_id)
            WHERE c.society_id=p_society AND c.id=p_receipt AND a.member_id=loan.member_id FOR UPDATE OF c;
        IF NOT FOUND OR receipt_day < loan.disbursed_on
            THEN RAISE EXCEPTION 'Receipt must belong to this member and loan period' USING ERRCODE='22023'; END IF;
        PERFORM vidyanidhi.lock_cash_day(p_society);
        SELECT * INTO previous FROM vidyanidhi.loan_receipt_postings
            WHERE society_id=p_society AND collection_id=p_receipt;
        IF FOUND THEN
            SELECT savings_account_id INTO prior_savings_account FROM vidyanidhi.savings_receipt_postings
                WHERE society_id=p_society AND collection_id=p_receipt;
            IF previous.application_id=p_application AND previous.purpose=p_purpose
                AND (prior_savings_account IS NULL OR prior_savings_account=p_savings_account)
                THEN RETURN previous.journal_id; END IF;
            RAISE EXCEPTION 'Receipt already posted' USING ERRCODE='23505';
        END IF;
        IF EXISTS (SELECT 1 FROM vidyanidhi.journal_entries WHERE society_id=p_society AND collection_id=p_receipt)
            THEN RAISE EXCEPTION 'Receipt already posted' USING ERRCODE='23505'; END IF;

        SELECT coalesce(sum(amount_bdt),0) INTO already_paid FROM vidyanidhi.loan_receipt_postings
            WHERE society_id=p_society AND application_id=p_application AND purpose=p_purpose;
        balance := CASE WHEN p_purpose='fund' THEN loan.emergency_fund_bdt ELSE loan.principal_bdt+loan.profit_bdt END - already_paid;
        IF p_purpose='fund' AND receipt_amount > balance
            THEN RAISE EXCEPTION 'Receipt exceeds fund balance' USING ERRCODE='P0001'; END IF;
        loan_amount := receipt_amount;
        savings_amount := 0;
        IF p_purpose='repayment' THEN
            SELECT greatest(least(total-already_paid, amount),0) INTO installment_amount FROM (
                SELECT installment_no,principal_bdt+profit_bdt AS amount,
                    sum(principal_bdt+profit_bdt) OVER (ORDER BY installment_no) AS total
                FROM vidyanidhi.loan_installments WHERE society_id=p_society AND application_id=p_application
            ) schedule WHERE total>already_paid ORDER BY installment_no LIMIT 1;
            IF NOT FOUND THEN RAISE EXCEPTION 'This loan has no unpaid installments' USING ERRCODE='P0001'; END IF;
            loan_amount := CASE WHEN receipt_amount>=installment_amount THEN installment_amount ELSE 0 END;
            savings_amount := receipt_amount-loan_amount;
            IF savings_amount>0 THEN
                PERFORM 1 FROM vidyanidhi.savings_accounts WHERE society_id=p_society AND id=p_savings_account
                    AND member_id=loan.member_id AND closed_at IS NULL FOR SHARE;
                IF NOT FOUND THEN RAISE EXCEPTION 'Choose an open savings account for the member' USING ERRCODE='22023'; END IF;
            END IF;
        END IF;
        INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind) VALUES
            (p_society,'loan_profit_income','ঋণের মুনাফা আয়','revenue'),
            (p_society,'emergency_fund_payable','আপৎকালীন তহবিল','liability'),
            (p_society,'member_savings_payable','সদস্য সঞ্চয় দায়','liability') ON CONFLICT DO NOTHING;
        IF (SELECT count(*) FROM vidyanidhi.ledger_accounts WHERE society_id=p_society AND (code,account_kind) IN
            (('loan_profit_income','revenue'),('emergency_fund_payable','liability'),('member_savings_payable','liability'))) <> 3
          THEN RAISE EXCEPTION 'Incorrect receipt ledger configuration' USING ERRCODE='XX000'; END IF;

        INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,collection_id,created_by)
            VALUES (p_society,receipt_day,CASE WHEN p_purpose='fund' THEN 'আপৎকালীন তহবিল'
                WHEN loan_amount=0 THEN 'সঞ্চয় জমা'
                WHEN savings_amount>0 THEN 'ঋণের কিস্তি ও সঞ্চয় জমা' ELSE 'ঋণের কিস্তি' END ||
                ' · আবেদন ' || p_application,p_receipt,p_actor) RETURNING id INTO journal;
        INSERT INTO vidyanidhi.journal_lines(society_id,journal_id,line_number,account_code,side,amount_bdt)
            VALUES (p_society,journal,1,'cash_on_hand','debit',receipt_amount);
        IF p_purpose='fund' THEN
            INSERT INTO vidyanidhi.journal_lines(society_id,journal_id,line_number,account_code,side,amount_bdt)
                VALUES (p_society,journal,2,'emergency_fund_payable','credit',receipt_amount);
        ELSIF loan_amount>0 THEN
            -- Allocate oldest installment first, principal before profit within each installment.
            WITH schedule AS (
                SELECT principal_bdt, coalesce(sum(principal_bdt+profit_bdt) OVER (
                    ORDER BY installment_no ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS before_installment
                FROM vidyanidhi.loan_installments WHERE society_id=p_society AND application_id=p_application
            )
            SELECT sum(greatest(least(already_paid+loan_amount-before_installment,principal_bdt),0)
                     - greatest(least(already_paid-before_installment,principal_bdt),0))
              INTO principal_paid FROM schedule;
            INSERT INTO vidyanidhi.journal_lines(society_id,journal_id,line_number,account_code,side,amount_bdt)
                SELECT p_society,journal,v.line,v.account,'credit',v.amount FROM
                (VALUES (2,'loan_principal_receivable',principal_paid),(3,'loan_profit_income',loan_amount-principal_paid))
                AS v(line,account,amount) WHERE v.amount > 0;
        END IF;
        IF savings_amount>0 THEN
            INSERT INTO vidyanidhi.journal_lines(society_id,journal_id,line_number,account_code,side,amount_bdt)
                VALUES (p_society,journal,4,'member_savings_payable','credit',savings_amount);
        END IF;
        UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE society_id=p_society AND id=journal;
        INSERT INTO vidyanidhi.loan_receipt_postings(society_id,collection_id,application_id,journal_id,purpose,amount_bdt)
            VALUES (p_society,p_receipt,p_application,journal,p_purpose,loan_amount);
        IF savings_amount>0 THEN
            INSERT INTO vidyanidhi.savings_receipt_postings(society_id,collection_id,savings_account_id,journal_id)
                VALUES (p_society,p_receipt,p_savings_account,journal);
        END IF;
        IF p_purpose='repayment' AND balance=loan_amount THEN
            UPDATE vidyanidhi.disbursed_loans SET settled_at=clock_timestamp()
              WHERE society_id=p_society AND application_id=p_application;
        END IF;
        RETURN journal;
    END;
    $posting$;
    REVOKE ALL ON FUNCTION vidyanidhi.post_loan_receipt(bigint,bigint,bigint,bigint,text,bigint) FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (15);
END;
$migration$;
COMMIT;
