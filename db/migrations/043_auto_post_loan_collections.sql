BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=43) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.member_collections ADD COLUMN purpose text NOT NULL DEFAULT 'regular'
      CHECK (purpose IN ('regular','fund'));

    CREATE FUNCTION vidyanidhi.post_loan_receipt_to_ledger(p_society bigint, p_actor bigint, p_application bigint,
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
        IF p_purpose IS NULL OR p_purpose NOT IN ('repayment','fund')
            THEN RAISE EXCEPTION 'Unknown payment purpose' USING ERRCODE='22023'; END IF;
        SELECT * INTO loan FROM vidyanidhi.disbursed_loans WHERE society_id=p_society AND application_id=p_application;
        IF NOT FOUND THEN RAISE EXCEPTION 'Loan not found' USING ERRCODE='22023'; END IF;
        SELECT c.amount_bdt,(c.recorded_at AT TIME ZONE 'Asia/Dhaka')::date INTO receipt_amount,receipt_day
            FROM vidyanidhi.member_collections c JOIN vidyanidhi.member_assignments a
            ON (a.society_id,a.id)=(c.society_id,c.assignment_id)
            WHERE c.society_id=p_society AND c.id=p_receipt AND a.member_id=loan.member_id FOR UPDATE OF c;
        IF NOT FOUND OR receipt_day < coalesce(loan.legacy_opening_on,loan.disbursed_on)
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
        balance := CASE WHEN p_purpose='fund' THEN loan.emergency_fund_bdt ELSE coalesce(loan.legacy_principal_due,loan.principal_bdt)+loan.profit_bdt END - already_paid;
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
            (p_society,'cash_on_hand','হাতে নগদ','asset'),
            (p_society,'loan_profit_income','ঋণের মুনাফা আয়','revenue'),
            (p_society,'emergency_fund_payable','আপৎকালীন তহবিল','liability'),
            (p_society,'member_savings_payable','সদস্য সঞ্চয় দায়','liability') ON CONFLICT DO NOTHING;
        IF (SELECT count(*) FROM vidyanidhi.ledger_accounts WHERE society_id=p_society AND (code,account_kind) IN
            (('cash_on_hand','asset'),('loan_profit_income','revenue'),('emergency_fund_payable','liability'),('member_savings_payable','liability'))) <> 4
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
    CREATE OR REPLACE FUNCTION vidyanidhi.post_loan_receipt(p_society bigint, p_actor bigint, p_application bigint,
        p_receipt bigint, p_purpose text, p_savings_account bigint DEFAULT NULL) RETURNS bigint
    LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $posting$
    BEGIN
        -- Match savings: take the staff and receipt locks before taking the cash-day lock.
        PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_actor
          AND enabled AND NOT password_change_required AND role='manager' FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Posting not permitted' USING ERRCODE='42501'; END IF;
        RETURN vidyanidhi.post_loan_receipt_to_ledger(p_society,p_actor,p_application,p_receipt,p_purpose,p_savings_account);
    END;
    $posting$;

    CREATE OR REPLACE FUNCTION vidyanidhi.record_member_collection(
        p_society_id bigint,
        p_officer_id bigint,
        p_member_id bigint,
        p_request_id uuid,
        p_amount_bdt numeric,
        p_purpose text
    ) RETURNS bigint
    LANGUAGE plpgsql
    SET search_path = pg_catalog, vidyanidhi
    AS $record$
    DECLARE
        previous_id bigint;
        previous_officer_id bigint;
        previous_member_id bigint;
        previous_amount numeric;
        previous_purpose text;
        active_assignment_id bigint;
        collection_id bigint;
    BEGIN
        IF p_society_id IS NULL OR p_officer_id IS NULL OR p_member_id IS NULL OR p_request_id IS NULL
            OR p_amount_bdt IS NULL OR p_amount_bdt <= 0 OR p_amount_bdt >= 1000000000000
            OR p_amount_bdt <> round(p_amount_bdt, 2) OR p_purpose IS NULL OR p_purpose NOT IN ('regular','fund') THEN
            RAISE EXCEPTION 'Invalid collection details' USING ERRCODE = '22023';
        END IF;

        PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society_id AND id=p_officer_id
          AND enabled AND NOT password_change_required AND (role='credit_officer' OR (role='manager' AND can_collect_members)) FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Collection permission required' USING ERRCODE='42501'; END IF;

        -- Serialize retries for the same society and request, even across connections.
        PERFORM pg_advisory_xact_lock(hashtextextended('member_collection:' || p_society_id || ':' || p_request_id, 0));

        SELECT c.id, a.officer_id, a.member_id, c.amount_bdt,c.purpose
          INTO previous_id, previous_officer_id, previous_member_id, previous_amount,previous_purpose
          FROM vidyanidhi.member_collections AS c
          JOIN vidyanidhi.member_assignments AS a ON a.society_id = c.society_id AND a.id = c.assignment_id
         WHERE c.society_id = p_society_id AND c.request_id = p_request_id;

        IF FOUND THEN
            IF previous_officer_id <> p_officer_id OR previous_member_id <> p_member_id OR previous_amount <> p_amount_bdt OR previous_purpose<>p_purpose THEN
                RAISE EXCEPTION 'Collection request already used with different details' USING ERRCODE = '22023';
            END IF;
            RETURN previous_id;
        END IF;

        SELECT a.id INTO active_assignment_id
          FROM vidyanidhi.member_assignments AS a
         WHERE a.society_id = p_society_id AND a.officer_id = p_officer_id
           AND a.member_id = p_member_id AND a.released_at IS NULL
           FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Member is not assigned to the collecting officer' USING ERRCODE = '42501';
        END IF;

        INSERT INTO vidyanidhi.member_collections (society_id, assignment_id, request_id, amount_bdt,purpose)
        VALUES (p_society_id, active_assignment_id, p_request_id, p_amount_bdt,p_purpose)
        RETURNING id INTO collection_id;
        RETURN collection_id;
    END;
    $record$;


    REVOKE ALL ON FUNCTION vidyanidhi.post_loan_receipt_to_ledger(bigint,bigint,bigint,bigint,text,bigint) FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.record_member_collection(bigint,bigint,bigint,uuid,numeric,text) FROM PUBLIC;
    CREATE OR REPLACE FUNCTION vidyanidhi.record_member_collection(
        p_society_id bigint,p_officer_id bigint,p_member_id bigint,p_request_id uuid,p_amount_bdt numeric
    ) RETURNS bigint LANGUAGE sql SET search_path=pg_catalog,vidyanidhi AS $compat$
        SELECT vidyanidhi.record_member_collection(p_society_id,p_officer_id,p_member_id,p_request_id,p_amount_bdt,'regular');
    $compat$;

    CREATE OR REPLACE FUNCTION vidyanidhi.post_unencumbered_collection() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $automatic$
    DECLARE
        member_key bigint;
        officer_key bigint;
        savings_key bigint;
        loan_key bigint;
    BEGIN
        -- The cash-day trigger serializes collections with disbursements and settlements.
        SELECT member_id, officer_id INTO STRICT member_key, officer_key
        FROM vidyanidhi.member_assignments WHERE (society_id,id)=(NEW.society_id,NEW.assignment_id);
        IF NEW.purpose='fund' THEN
            SELECT d.application_id INTO loan_key FROM vidyanidhi.disbursed_loans d
            WHERE d.society_id=NEW.society_id AND d.member_id=member_key
              AND d.emergency_fund_bdt > (SELECT coalesce(sum(p.amount_bdt),0)
                FROM vidyanidhi.loan_receipt_postings p WHERE (p.society_id,p.application_id)=(d.society_id,d.application_id)
                AND p.purpose='fund')
            ORDER BY d.application_id DESC LIMIT 1;
            IF NOT FOUND THEN RAISE EXCEPTION 'No outstanding emergency fund' USING ERRCODE='P0001'; END IF;
            PERFORM vidyanidhi.post_loan_receipt_to_ledger(NEW.society_id,officer_key,loan_key,NEW.id,'fund',NULL);
            RETURN NEW;
        END IF;
        SELECT application_id INTO loan_key FROM vidyanidhi.disbursed_loans
        WHERE society_id=NEW.society_id AND member_id=member_key AND settled_at IS NULL;

        SELECT id INTO savings_key FROM vidyanidhi.savings_accounts
        WHERE society_id=NEW.society_id AND member_id=member_key AND closed_at IS NULL
        ORDER BY (label='সাধারণ সঞ্চয়') DESC,id LIMIT 1 FOR SHARE;
        IF NOT FOUND THEN
            INSERT INTO vidyanidhi.savings_accounts(society_id,member_id,label)
            VALUES (NEW.society_id,member_key,'সাধারণ সঞ্চয়') RETURNING id INTO savings_key;
        END IF;
        IF loan_key IS NULL THEN
            PERFORM vidyanidhi.post_savings_receipt_to_ledger(NEW.society_id,officer_key,NEW.id,savings_key);
        ELSE
            PERFORM vidyanidhi.post_loan_receipt_to_ledger(NEW.society_id,officer_key,loan_key,NEW.id,'repayment',savings_key);
        END IF;
        RETURN NEW;
    END;
    $automatic$;


    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (43);
END;
$migration$;
COMMIT;
