BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 11) THEN RETURN; END IF;

    ALTER TABLE vidyanidhi.loan_applications ADD UNIQUE (society_id, id, member_id);

    CREATE TABLE vidyanidhi.disbursed_loans (
        society_id bigint NOT NULL,
        application_id bigint NOT NULL,
        member_id bigint NOT NULL,
        journal_id bigint NOT NULL,
        disbursed_on date NOT NULL,
        principal_bdt numeric NOT NULL CHECK (principal_bdt > 0),
        profit_bdt numeric NOT NULL CHECK (profit_bdt = round(principal_bdt * 0.12, 2)),
        emergency_fund_bdt numeric NOT NULL CHECK (emergency_fund_bdt = round(principal_bdt * 0.0175, 2)),
        settled_at timestamptz,
        PRIMARY KEY (society_id, application_id),
        UNIQUE (society_id, journal_id),
        FOREIGN KEY (society_id, application_id, member_id)
            REFERENCES vidyanidhi.loan_applications(society_id, id, member_id),
        FOREIGN KEY (society_id, journal_id) REFERENCES vidyanidhi.journal_entries(society_id, id)
    );
    CREATE UNIQUE INDEX one_active_loan_per_member ON vidyanidhi.disbursed_loans(society_id, member_id)
        WHERE settled_at IS NULL;

    CREATE TABLE vidyanidhi.loan_installments (
        society_id bigint NOT NULL,
        application_id bigint NOT NULL,
        installment_no integer NOT NULL CHECK (installment_no BETWEEN 1 AND 112),
        due_on date NOT NULL,
        principal_bdt numeric NOT NULL CHECK (principal_bdt >= 0),
        profit_bdt numeric NOT NULL CHECK (profit_bdt >= 0),
        PRIMARY KEY (society_id, application_id, installment_no),
        UNIQUE (society_id, application_id, due_on),
        FOREIGN KEY (society_id, application_id) REFERENCES vidyanidhi.disbursed_loans(society_id, application_id)
    );

    CREATE FUNCTION vidyanidhi.disburse_loan(p_society bigint, p_actor bigint, p_application bigint, p_day date)
    RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $disburse$
    DECLARE
        application vidyanidhi.loan_applications%ROWTYPE;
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
        current_business_day := (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date;
        IF p_day IS DISTINCT FROM current_business_day THEN RAISE EXCEPTION 'Business date changed' USING ERRCODE='22023'; END IF;
        IF EXISTS (SELECT 1 FROM vidyanidhi.cash_closings WHERE society_id=p_society AND business_day >= p_day)
            THEN RAISE EXCEPTION 'Business day closed' USING ERRCODE='23514'; END IF;
        IF EXISTS (SELECT 1 FROM vidyanidhi.disbursed_loans
            WHERE society_id=p_society AND member_id=application.member_id AND settled_at IS NULL)
            THEN RAISE EXCEPTION 'A loan is already active' USING ERRCODE='23505'; END IF;

        principal := application.requested_bdt;
        profit := round(principal * 0.12, 2);
        fund := round(principal * 0.0175, 2);
        SELECT coalesce(sum(CASE WHEN l.side='debit' THEN l.amount_bdt ELSE -l.amount_bdt END),0)
            INTO cash_balance FROM vidyanidhi.journal_lines l
            JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(l.society_id,l.journal_id)
            WHERE l.society_id=p_society AND l.account_code='cash_on_hand' AND j.posted_at IS NOT NULL
                AND j.entry_day <= p_day;
        IF cash_balance < principal THEN RAISE EXCEPTION 'Insufficient posted cash' USING ERRCODE='P0001'; END IF;

        INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind)
            VALUES (p_society,'loan_principal_receivable','ঋণের মূলধন পাওনা','asset') ON CONFLICT DO NOTHING;
        IF NOT EXISTS (SELECT 1 FROM vidyanidhi.ledger_accounts
            WHERE society_id=p_society AND code='loan_principal_receivable' AND account_kind='asset')
            THEN RAISE EXCEPTION 'Incorrect loan ledger configuration' USING ERRCODE='XX000'; END IF;
        INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
            VALUES (p_society,p_day,'ঋণ বিতরণ · আবেদন ' || p_application,p_actor) RETURNING id INTO journal;
        INSERT INTO vidyanidhi.journal_lines(society_id,journal_id,line_number,account_code,side,amount_bdt) VALUES
            (p_society,journal,1,'loan_principal_receivable','debit',principal),
            (p_society,journal,2,'cash_on_hand','credit',principal);
        UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE society_id=p_society AND id=journal;
        INSERT INTO vidyanidhi.disbursed_loans(society_id,application_id,member_id,journal_id,disbursed_on,
            principal_bdt,profit_bdt,emergency_fund_bdt)
            VALUES (p_society,p_application,application.member_id,journal,p_day,principal,profit,fund);

        INSERT INTO vidyanidhi.loan_installments(society_id,application_id,installment_no,due_on,principal_bdt,profit_bdt)
        WITH days AS (
            SELECT (p_day + offset_day) AS due_on
            FROM generate_series(1,5000) AS day_offsets(offset_day)
            WHERE NOT EXISTS (SELECT 1 FROM vidyanidhi.calendar_days c
                WHERE c.society_id=p_society AND c.day=p_day+offset_day AND c.closed)
            ORDER BY offset_day LIMIT 112
        ), payments AS (
            SELECT due_on, row_number() OVER (ORDER BY due_on) AS installment_no,
                round((principal+profit)*row_number() OVER (ORDER BY due_on)/112,2) AS cumulative
            FROM days
        ), shares AS (
            SELECT *, trunc(cumulative*principal/(principal+profit),2) AS cumulative_principal FROM payments
        ), amounts AS (
            SELECT *, cumulative-lag(cumulative,1,0::numeric) OVER (ORDER BY due_on) AS amount,
                cumulative_principal-lag(cumulative_principal,1,0::numeric) OVER (ORDER BY due_on) AS principal_part
            FROM shares
        ) SELECT p_society,p_application,installment_no,due_on,principal_part,amount-principal_part FROM amounts;
        GET DIAGNOSTICS inserted_count = ROW_COUNT;
        IF inserted_count <> 112 THEN RAISE EXCEPTION 'Incomplete loan calendar' USING ERRCODE='22023'; END IF;
        RETURN journal;
    END;
    $disburse$;
    REVOKE ALL ON FUNCTION vidyanidhi.disburse_loan(bigint,bigint,bigint,date) FROM PUBLIC;
    REVOKE ALL ON TABLE vidyanidhi.disbursed_loans, vidyanidhi.loan_installments FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (11);
END;
$migration$;
COMMIT;
