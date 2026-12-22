BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 69) THEN
        RETURN;
    END IF;

    -- Insurance (1.75% of principal) is collected in cash at disbursement,
    -- not as a later collection. Loans disbursed before this migration
    -- keep insurance_collected_at NULL and their fund balance stays
    -- collectable the old way. The insurance is never refunded (Q4).
    ALTER TABLE vidyanidhi.disbursed_loans
        ADD COLUMN insurance_collected_at timestamptz;

    DROP FUNCTION vidyanidhi.disburse_loan(bigint, bigint, bigint, date);
    CREATE FUNCTION vidyanidhi.disburse_loan(
        p_society bigint, p_actor bigint, p_application bigint, p_day date,
        p_insurance_cash_received boolean
    ) RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $disburse$
    DECLARE
        application vidyanidhi.loan_applications%ROWTYPE;
        product vidyanidhi.loan_products%ROWTYPE;
        current_business_day date;
        journal bigint;
        cash_balance numeric;
        principal numeric;
        profit numeric;
        fund numeric;
        inserted_count integer;
    BEGIN
        PERFORM vidyanidhi.lock_cash_day(p_society);
        PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_actor
            AND role='manager' AND enabled AND NOT password_change_required FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Disbursement not permitted' USING ERRCODE='42501'; END IF;

        SELECT * INTO application FROM vidyanidhi.loan_applications
            WHERE society_id=p_society AND id=p_application AND decision='approved' FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Approval required' USING ERRCODE='22023'; END IF;

        SELECT journal_id INTO journal FROM vidyanidhi.disbursed_loans
            WHERE society_id=p_society AND application_id=p_application;
        IF FOUND THEN RETURN journal; END IF;

        IF NOT coalesce(p_insurance_cash_received, false) THEN
            RAISE EXCEPTION 'Insurance cash must be received first' USING ERRCODE='22023';
        END IF;
        SELECT * INTO product FROM vidyanidhi.loan_products
            WHERE society_id=p_society AND frequency=application.frequency AND enabled FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Loan product rules are not decided' USING ERRCODE='22023';
        END IF;

        current_business_day := (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date;
        IF p_day IS DISTINCT FROM current_business_day THEN RAISE EXCEPTION 'Business date changed' USING ERRCODE='22023'; END IF;
        IF EXISTS (SELECT 1 FROM vidyanidhi.cash_closings WHERE society_id=p_society AND business_day >= p_day)
            THEN RAISE EXCEPTION 'Business day closed' USING ERRCODE='23514'; END IF;
        IF EXISTS (SELECT 1 FROM vidyanidhi.disbursed_loans
            WHERE society_id=p_society AND member_id=application.member_id AND settled_at IS NULL)
            THEN RAISE EXCEPTION 'A loan is already active' USING ERRCODE='23505'; END IF;

        principal := application.requested_bdt;
        profit := round(principal * product.profit_rate, 2);
        fund := round(principal * product.insurance_rate, 2);
        -- The disbursement CHECKs still pin 12% / 1.75%; a different product
        -- rate needs its own migration before it can disburse.
        SELECT coalesce(sum(CASE WHEN l.side='debit' THEN l.amount_bdt ELSE -l.amount_bdt END),0)
            INTO cash_balance FROM vidyanidhi.journal_lines l
            JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(l.society_id,l.journal_id)
            WHERE l.society_id=p_society AND l.account_code='cash_on_hand' AND j.posted_at IS NOT NULL
                AND j.entry_day <= p_day;
        -- Insurance cash arrives in the same moment but does not count
        -- toward the cash needed for the principal.
        IF cash_balance < principal THEN RAISE EXCEPTION 'Insufficient posted cash' USING ERRCODE='P0001'; END IF;

        INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind) VALUES
            (p_society,'loan_principal_receivable','ঋণের মূলধন পাওনা','asset'),
            (p_society,'emergency_fund_payable','ঝুঁকি/বীমা তহবিল','liability')
            ON CONFLICT DO NOTHING;
        IF (SELECT count(*) FROM vidyanidhi.ledger_accounts WHERE society_id=p_society AND
            (code,account_kind) IN (('loan_principal_receivable','asset'),
                                    ('emergency_fund_payable','liability'))) <> 2
            THEN RAISE EXCEPTION 'Incorrect loan ledger configuration' USING ERRCODE='XX000'; END IF;

        INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
            VALUES (p_society,p_day,'ঋণ বিতরণ ও বীমা গ্রহণ · আবেদন ' || p_application,p_actor)
            RETURNING id INTO journal;
        -- One journal, cash on both sides, so the cashbook shows the
        -- disbursement and the insurance receipt as separate lines.
        INSERT INTO vidyanidhi.journal_lines(society_id,journal_id,line_number,account_code,side,amount_bdt)
            SELECT p_society,journal,v.line,v.account,v.side,v.amount FROM
            (VALUES (1,'loan_principal_receivable','debit',principal),
                    (2,'cash_on_hand','credit',principal),
                    (3,'cash_on_hand','debit',fund),
                    (4,'emergency_fund_payable','credit',fund)) AS v(line,account,side,amount)
            WHERE v.amount > 0;
        UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp()
            WHERE society_id=p_society AND id=journal;
        INSERT INTO vidyanidhi.disbursed_loans(society_id,application_id,member_id,journal_id,disbursed_on,
            principal_bdt,profit_bdt,emergency_fund_bdt,frequency,installment_count,cycle_no,
            insurance_collected_at)
            VALUES (p_society,p_application,application.member_id,journal,p_day,principal,profit,fund,
                product.frequency,product.installment_count,
                (SELECT count(*)+1 FROM vidyanidhi.disbursed_loans
                 WHERE society_id=p_society AND member_id=application.member_id),
                clock_timestamp());

        -- Due dates follow the product frequency. Closed days are skipped
        -- for daily loans and shift weekly/monthly targets to the next
        -- open day; only the daily product is enabled today.
        INSERT INTO vidyanidhi.loan_installments(society_id,application_id,installment_no,due_on,principal_bdt,profit_bdt)
        WITH RECURSIVE slots AS (
            SELECT 1 AS n, CASE product.frequency
                               WHEN 'daily' THEN p_day + 1
                               WHEN 'weekly' THEN p_day + 7
                               ELSE (p_day + interval '1 month')::date END AS target
            UNION ALL
            SELECT n + 1, CASE product.frequency
                              WHEN 'daily' THEN target + 1
                              WHEN 'weekly' THEN p_day + 7 * (n + 1)
                              ELSE (p_day + make_interval(months => n + 1))::date END
            FROM slots
            WHERE n < CASE WHEN product.frequency = 'daily' THEN 5000
                           ELSE product.installment_count END
        ), open_days AS (
            SELECT n, (SELECT min(g.d)::date
                       FROM generate_series(s.target, s.target + 30, interval '1 day') AS g(d)
                       WHERE NOT EXISTS (SELECT 1 FROM vidyanidhi.calendar_days c
                                         WHERE c.society_id=p_society AND c.day=g.d::date AND c.closed)) AS due_on
            FROM slots s
            WHERE product.frequency <> 'daily'
               OR NOT EXISTS (SELECT 1 FROM vidyanidhi.calendar_days c
                              WHERE c.society_id=p_society AND c.day=s.target AND c.closed)
        ), days AS (
            SELECT due_on FROM open_days WHERE due_on IS NOT NULL
            ORDER BY due_on LIMIT product.installment_count
        ), payments AS (
            SELECT due_on, row_number() OVER (ORDER BY due_on) AS installment_no,
                round((principal+profit)*row_number() OVER (ORDER BY due_on)/product.installment_count,2) AS cumulative
            FROM days
        ), shares AS (
            SELECT *, trunc(cumulative*principal/(principal+profit),2) AS cumulative_principal FROM payments
        ), amounts AS (
            SELECT *, cumulative-lag(cumulative,1,0::numeric) OVER (ORDER BY due_on) AS amount,
                cumulative_principal-lag(cumulative_principal,1,0::numeric) OVER (ORDER BY due_on) AS principal_part
            FROM shares
        ) SELECT p_society,p_application,installment_no,due_on,principal_part,amount-principal_part FROM amounts;
        GET DIAGNOSTICS inserted_count = ROW_COUNT;
        IF inserted_count <> product.installment_count THEN
            RAISE EXCEPTION 'Incomplete loan calendar' USING ERRCODE='22023';
        END IF;
        RETURN journal;
    END;
    $disburse$;
    REVOKE ALL ON FUNCTION vidyanidhi.disburse_loan(bigint,bigint,bigint,date,boolean) FROM PUBLIC;

    -- Insurance already collected at disbursement must never be collected
    -- again as a fund receipt (double collection guard).
    CREATE OR REPLACE FUNCTION vidyanidhi.post_loan_receipt_to_ledger(p_society bigint, p_actor bigint, p_application bigint,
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
        balance := CASE WHEN p_purpose='fund' THEN CASE WHEN loan.insurance_collected_at IS NOT NULL THEN 0 ELSE loan.emergency_fund_bdt END ELSE coalesce(loan.legacy_principal_due,loan.principal_bdt)+loan.profit_bdt END - already_paid;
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
              AND d.insurance_collected_at IS NULL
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
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (69);
END;
$migration$;
COMMIT;
