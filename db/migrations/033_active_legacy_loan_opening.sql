BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=33) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.loan_applications ADD COLUMN legacy_reference text, ADD UNIQUE(society_id,legacy_reference);
    ALTER TABLE vidyanidhi.loan_applications DROP CONSTRAINT loan_applications_check;
    ALTER TABLE vidyanidhi.loan_applications ADD CHECK (
      (legacy_reference IS NOT NULL AND decision IS NOT DISTINCT FROM 'approved' AND decided_by= submitted_by AND decided_at>=submitted_at)
      OR (legacy_reference IS NULL AND (
        (decision IS NULL AND decided_by IS NULL AND decided_at IS NULL)
        OR (decision IS NOT NULL AND decided_by IS NOT NULL AND decided_by<>submitted_by AND decided_at IS NOT NULL AND decided_at>=submitted_at
          AND (decision<>'rejected' OR nullif(btrim(decision_note),'') IS NOT NULL))
      ))
    );
    ALTER TABLE vidyanidhi.disbursed_loans ADD COLUMN legacy_opening_on date,
      ADD COLUMN legacy_principal_due numeric, DROP CONSTRAINT disbursed_loans_check,
      DROP CONSTRAINT disbursed_loans_check1, DROP CONSTRAINT disbursed_loans_society_id_journal_id_key;
    ALTER TABLE vidyanidhi.disbursed_loans ADD CHECK (
      (legacy_opening_on IS NULL AND legacy_principal_due IS NULL AND profit_bdt=round(principal_bdt*0.12,2)
        AND emergency_fund_bdt=round(principal_bdt*0.0175,2))
      OR (legacy_opening_on IS NOT NULL AND legacy_principal_due IS NOT NULL AND legacy_opening_on>=disbursed_on
        AND legacy_principal_due BETWEEN 0 AND principal_bdt AND profit_bdt>=0 AND emergency_fund_bdt=0)
    );
    CREATE UNIQUE INDEX disbursed_loan_live_journal ON vidyanidhi.disbursed_loans(society_id,journal_id) WHERE legacy_opening_on IS NULL;
    CREATE OR REPLACE FUNCTION vidyanidhi.enforce_second_loan_approval() RETURNS trigger
      LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $enforce$
    BEGIN
      IF NEW.legacy_opening_on IS NOT NULL THEN
        IF NOT EXISTS(SELECT 1 FROM vidyanidhi.loan_applications a JOIN vidyanidhi.journal_entries j
          ON j.society_id=a.society_id AND j.id=NEW.journal_id AND j.created_by=a.submitted_by
          WHERE a.society_id=NEW.society_id AND a.id=NEW.application_id AND a.legacy_reference IS NOT NULL
            AND j.entry_day=NEW.legacy_opening_on AND j.posted_at IS NULL AND j.memo='অফিসের প্রারম্ভিক স্থিতি') THEN
          RAISE EXCEPTION 'Invalid legacy opening journal' USING ERRCODE='23514';
        END IF;
      ELSIF vidyanidhi.requires_second_loan_approval(NEW.principal_bdt) AND NOT EXISTS (
        SELECT 1 FROM vidyanidhi.loan_second_approvals a WHERE (a.society_id,a.application_id)=(NEW.society_id,NEW.application_id)
      ) THEN RAISE EXCEPTION 'Administrator second approval required' USING ERRCODE='55000'; END IF;
      RETURN NEW;
    END;
    $enforce$;
    CREATE OR REPLACE FUNCTION vidyanidhi.post_office_opening(sid bigint,aid bigint,rev uuid)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $post$
    DECLARE
      payload_data jsonb;
      opening_day date;
      journal bigint;
      total_debit numeric;
      total_credit numeric;
      items jsonb;
      item record;
      savings_total numeric;
      savings_items jsonb;
      member_items jsonb;
      loan_items jsonb;
      installment_items jsonb;
      loan_total numeric;
      loan_row record;
      application bigint;
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=sid AND id=aid AND enabled
        AND NOT password_change_required AND role='admin' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
      PERFORM vidyanidhi.lock_cash_day(sid);
      SELECT journal_id INTO journal FROM vidyanidhi.office_opening_postings WHERE society_id=sid AND revision=rev;
      IF FOUND THEN RETURN journal; END IF;
      SELECT payload INTO payload_data FROM vidyanidhi.opening_balance_drafts WHERE society_id=sid AND revision=rev FOR SHARE;
      IF NOT FOUND OR
        EXISTS (SELECT 1 FROM vidyanidhi.journal_entries WHERE society_id=sid) OR
        EXISTS (SELECT 1 FROM vidyanidhi.member_collections WHERE society_id=sid) OR
        EXISTS (SELECT 1 FROM vidyanidhi.office_opening_postings WHERE society_id=sid) THEN
        RAISE EXCEPTION 'Opening draft, member balances or existing activity blocked posting' USING ERRCODE='23514';
      END IF;
      opening_day := (payload_data->>'day')::date;
      IF opening_day IS NULL OR opening_day > (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date THEN
        RAISE EXCEPTION 'Invalid opening date' USING ERRCODE='22023';
      END IF;
      SELECT coalesce(jsonb_agg(to_jsonb(q)),'[]'::jsonb) INTO savings_items FROM (
        SELECT trim(x[1]) AS member, trim(x[2]) AS reference, trim(x[3]) AS label,
          translate(trim(x[4]),'০১২৩৪৫৬৭৮৯','0123456789')::numeric AS amount, cardinality(x) AS cols
        FROM (SELECT string_to_array(line,E'\t') AS x
              FROM regexp_split_to_table(coalesce(payload_data->>'savings_rows',''),E'\r?\n') line
              WHERE btrim(line) <> '') rows
      ) q;
      SELECT coalesce(jsonb_agg(to_jsonb(q)),'[]'::jsonb) INTO member_items FROM (
        SELECT trim(x[1]) AS member, translate(trim(x[2]),'০১২৩৪৫৬৭৮৯','0123456789')::numeric AS loan,
          translate(trim(x[3]),'০১২৩৪৫৬৭৮৯','0123456789')::numeric AS savings, cardinality(x) AS cols
        FROM (SELECT string_to_array(line,E'\t') AS x
              FROM regexp_split_to_table(coalesce(payload_data->>'member_rows',''),E'\r?\n') line
              WHERE btrim(line) <> '') rows
      ) q;
      WITH details AS (
        SELECT * FROM jsonb_to_recordset(savings_items) AS x(member text,reference text,label text,amount numeric,cols integer)
      ), members AS (
        SELECT * FROM jsonb_to_recordset(member_items) AS x(member text,loan numeric,savings numeric,cols integer)
      ), sums AS (SELECT member,sum(amount) AS total FROM details GROUP BY member)
      SELECT coalesce(sum(savings),0),coalesce(sum(loan),0) INTO savings_total,loan_total FROM members m
      HAVING NOT EXISTS (SELECT 1 FROM details d WHERE cols<>4 OR reference IS NULL OR char_length(reference) NOT BETWEEN 1 AND 60
        OR label IS NULL OR char_length(label) NOT BETWEEN 1 AND 80 OR amount IS NULL OR amount<0 OR amount<>round(amount,2)
        OR NOT EXISTS (SELECT 1 FROM members x WHERE x.member=d.member))
      AND NOT EXISTS (SELECT 1 FROM details GROUP BY member,reference HAVING count(*)>1)
      AND NOT EXISTS (SELECT 1 FROM members GROUP BY member HAVING count(*)>1)
      AND NOT EXISTS (SELECT 1 FROM members x LEFT JOIN sums s USING (member)
        WHERE x.cols<>3 OR (x.loan IS NULL OR x.loan<0 OR x.loan<>round(x.loan,2)) OR x.savings IS DISTINCT FROM coalesce(s.total,0)
          OR NOT EXISTS (SELECT 1 FROM vidyanidhi.members member WHERE member.society_id=sid AND member.member_number=x.member));
      IF NOT FOUND OR savings_total IS DISTINCT FROM (payload_data->>'savings')::numeric OR loan_total IS DISTINCT FROM (payload_data->>'receivables')::numeric THEN
        RAISE EXCEPTION 'Savings opening balances do not reconcile' USING ERRCODE='23514';
      END IF;
      SELECT coalesce(jsonb_agg(to_jsonb(q)),'[]'::jsonb) INTO loan_items FROM (
        SELECT trim(x[1]) AS member,trim(x[2]) AS reference,trim(x[3])::date AS issued,
          translate(trim(x[4]),'০১২৩৪৫৬৭৮৯','0123456789')::numeric AS original,cardinality(x) AS cols
        FROM (SELECT string_to_array(line,E'\t') x FROM regexp_split_to_table(coalesce(payload_data->>'contract_rows',''),E'\r?\n') line WHERE btrim(line)<>'') rows
      ) q;
      SELECT coalesce(jsonb_agg(to_jsonb(q)),'[]'::jsonb) INTO installment_items FROM (
        SELECT trim(x[1]) AS member,trim(x[2])::date AS due,
          translate(trim(x[3]),'০১২৩৪৫৬৭৮৯','0123456789')::integer AS number,
          translate(trim(x[4]),'০১২৩৪৫৬৭৮৯','0123456789')::numeric AS principal,
          translate(trim(x[5]),'০১২৩৪৫৬৭৮৯','0123456789')::numeric AS profit,cardinality(x) AS cols
        FROM (SELECT string_to_array(line,E'\t') x FROM regexp_split_to_table(coalesce(payload_data->>'loan_rows',''),E'\r?\n') line WHERE btrim(line)<>'') rows
      ) q;
      IF EXISTS (
        WITH contracts AS (SELECT * FROM jsonb_to_recordset(loan_items) AS x(member text,reference text,issued date,original numeric,cols integer)),
        schedule AS (SELECT * FROM jsonb_to_recordset(installment_items) AS x(member text,due date,number integer,principal numeric,profit numeric,cols integer)),
        members AS (SELECT * FROM jsonb_to_recordset(member_items) AS x(member text,loan numeric)),
        totals AS (SELECT member,sum(principal) principal,sum(profit) profit,count(*) runs FROM schedule GROUP BY member)
        SELECT 1 WHERE
          EXISTS(SELECT 1 FROM contracts GROUP BY member HAVING count(*)>1) OR
          EXISTS(SELECT 1 FROM contracts GROUP BY reference HAVING count(*)>1) OR
          EXISTS(SELECT 1 FROM schedule GROUP BY member,number HAVING count(*)>1) OR
          EXISTS(SELECT 1 FROM schedule GROUP BY member,due HAVING count(*)>1) OR
          EXISTS(SELECT 1 FROM schedule s LEFT JOIN contracts c USING (member)
            WHERE c.member IS NULL OR s.cols<>5 OR s.due IS NULL OR s.due<c.issued OR s.number IS NULL OR s.number NOT BETWEEN 1 AND 112
              OR s.principal IS NULL OR s.profit IS NULL OR s.principal<0 OR s.profit<0 OR s.principal+s.profit<=0
              OR s.principal<>round(s.principal,2) OR s.profit<>round(s.profit,2)
              OR EXISTS(SELECT 1 FROM schedule prior WHERE prior.member=s.member AND prior.number<s.number AND prior.due>=s.due)) OR
          EXISTS(SELECT 1 FROM contracts c LEFT JOIN members m USING(member) LEFT JOIN totals t USING(member)
            WHERE m.member IS NULL OR c.cols<>4 OR c.reference IS NULL OR char_length(c.reference) NOT BETWEEN 1 AND 60
              OR c.issued IS NULL OR c.issued>opening_day OR c.original IS NULL OR c.original<=0
              OR c.original>=1000000000000 OR c.original<>round(c.original,2) OR c.original<m.loan OR t.runs IS NULL OR t.principal IS DISTINCT FROM m.loan) OR
          EXISTS(SELECT 1 FROM members m WHERE m.loan>0 AND NOT EXISTS(SELECT 1 FROM contracts c WHERE c.member=m.member))
      ) THEN RAISE EXCEPTION 'Legacy loan schedule does not reconcile' USING ERRCODE='23514'; END IF;
      SELECT jsonb_agg(to_jsonb(v)),sum(amount) FILTER (WHERE side='debit'),sum(amount) FILTER (WHERE side='credit')
      INTO items,total_debit,total_credit
      FROM (VALUES
        (8,'loan_principal_receivable','ঋণের মূলধন পাওনা','asset','debit',loan_total),
        (1,'cash_on_hand','হাতে নগদ','asset','debit',(payload_data->>'cash')::numeric),
        (2,'bank_balance','ব্যাংক স্থিতি','asset','debit',(payload_data->>'bank')::numeric),
        (3,'opening_other_assets','অন্যান্য সম্পদ','asset','debit',(payload_data->>'other_assets')::numeric),
        (4,'society_borrowings_payable','সমিতির ঋণ দায়','liability','credit',(payload_data->>'borrowings')::numeric),
        (5,'opening_other_liabilities','অন্যান্য দায়','liability','credit',(payload_data->>'other_liabilities')::numeric),
        (7,'member_savings_payable','সদস্য সঞ্চয় দায়','liability','credit',savings_total),
        (6,'opening_equity','মূলধন ও সঞ্চিত তহবিল','equity','credit',(payload_data->>'equity')::numeric)
      ) v(line,code,label,kind,side,amount);
      IF coalesce(total_debit,0)<=0 OR total_debit IS DISTINCT FROM total_credit THEN
        RAISE EXCEPTION 'Opening totals must balance' USING ERRCODE='23514';
      END IF;
      INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
        VALUES(sid,opening_day,'অফিসের প্রারম্ভিক স্থিতি',aid) RETURNING id INTO journal;
      FOR item IN SELECT * FROM jsonb_to_recordset(items) AS v(line integer,code text,label text,kind text,side text,amount numeric)
      LOOP
        IF item.amount IS NULL OR item.amount<0 OR item.amount<>round(item.amount,2) THEN
          RAISE EXCEPTION 'Invalid opening amount' USING ERRCODE='22023';
        END IF;
        IF item.amount=0 THEN CONTINUE; END IF;
        INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind)
          VALUES(sid,item.code,item.label,item.kind) ON CONFLICT (society_id,code) DO NOTHING;
        IF NOT EXISTS (SELECT 1 FROM vidyanidhi.ledger_accounts WHERE society_id=sid AND code=item.code AND account_kind=item.kind) THEN
          RAISE EXCEPTION 'Opening ledger account type mismatch' USING ERRCODE='23514';
        END IF;
        INSERT INTO vidyanidhi.journal_lines VALUES(sid,journal,item.line,item.code,item.side,item.amount);
      END LOOP;
      INSERT INTO vidyanidhi.savings_accounts(society_id,member_id,label,daily_target_bdt,legacy_reference,opening_bdt)
      SELECT sid,m.id,d.label,0,d.reference,d.amount
      FROM jsonb_to_recordset(savings_items) d(member text,reference text,label text,amount numeric)
      JOIN vidyanidhi.members m ON m.society_id=sid AND m.member_number=d.member;
      FOR loan_row IN
        SELECT c.*,m.id AS member_id,d.loan AS principal_due,
          (SELECT sum(s.profit) FROM jsonb_to_recordset(installment_items) s(member text,profit numeric) WHERE s.member=c.member) AS profit_due
        FROM jsonb_to_recordset(loan_items) c(member text,reference text,issued date,original numeric)
        JOIN jsonb_to_recordset(member_items) d(member text,loan numeric) USING(member)
        JOIN vidyanidhi.members m ON m.society_id=sid AND m.member_number=c.member
      LOOP
        INSERT INTO vidyanidhi.loan_applications(society_id,member_id,submitted_by,request_id,requested_bdt,purpose,decision,decided_by,submitted_at,decided_at,legacy_reference)
          VALUES(sid,loan_row.member_id,aid,gen_random_uuid(),loan_row.original,'পুরোনো ঋণ স্থানান্তর','approved',aid,transaction_timestamp(),transaction_timestamp(),loan_row.reference)
          RETURNING id INTO application;
        INSERT INTO vidyanidhi.disbursed_loans(society_id,application_id,member_id,journal_id,disbursed_on,principal_bdt,profit_bdt,emergency_fund_bdt,legacy_opening_on,legacy_principal_due)
          VALUES(sid,application,loan_row.member_id,journal,loan_row.issued,loan_row.original,loan_row.profit_due,0,opening_day,loan_row.principal_due);
        INSERT INTO vidyanidhi.loan_installments(society_id,application_id,installment_no,due_on,principal_bdt,profit_bdt)
          SELECT sid,application,s.number,s.due,s.principal,s.profit
          FROM jsonb_to_recordset(installment_items) s(member text,number integer,due date,principal numeric,profit numeric)
          WHERE s.member=loan_row.member;
      END LOOP;
      UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE society_id=sid AND id=journal;
      INSERT INTO vidyanidhi.office_opening_postings VALUES(sid,rev,journal);
      RETURN journal;
    END;
    $post$;
    CREATE OR REPLACE FUNCTION vidyanidhi.post_loan_receipt(p_society bigint, p_actor bigint, p_application bigint,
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
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (33);
END;
$migration$;
COMMIT;
