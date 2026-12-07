BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=30) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.savings_accounts
      ADD COLUMN opening_bdt numeric(14,2) NOT NULL DEFAULT 0 CHECK (opening_bdt>=0),
      ADD COLUMN legacy_reference text,
      ADD UNIQUE (society_id,member_id,legacy_reference);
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
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=sid AND id=aid AND enabled
        AND NOT password_change_required AND role='admin' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
      PERFORM vidyanidhi.lock_cash_day(sid);
      SELECT journal_id INTO journal FROM vidyanidhi.office_opening_postings WHERE society_id=sid AND revision=rev;
      IF FOUND THEN RETURN journal; END IF;
      SELECT payload INTO payload_data FROM vidyanidhi.opening_balance_drafts WHERE society_id=sid AND revision=rev FOR SHARE;
      IF NOT FOUND OR coalesce((payload_data->>'receivables')::numeric,-1)<>0 OR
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
      SELECT coalesce(sum(savings),0) INTO savings_total FROM members m
      HAVING NOT EXISTS (SELECT 1 FROM details d WHERE cols<>4 OR reference IS NULL OR char_length(reference) NOT BETWEEN 1 AND 60
        OR label IS NULL OR char_length(label) NOT BETWEEN 1 AND 80 OR amount IS NULL OR amount<0 OR amount<>round(amount,2)
        OR NOT EXISTS (SELECT 1 FROM members x WHERE x.member=d.member))
      AND NOT EXISTS (SELECT 1 FROM details GROUP BY member,reference HAVING count(*)>1)
      AND NOT EXISTS (SELECT 1 FROM members GROUP BY member HAVING count(*)>1)
      AND NOT EXISTS (SELECT 1 FROM members x LEFT JOIN sums s USING (member)
        WHERE x.cols<>3 OR x.loan IS DISTINCT FROM 0 OR x.savings IS DISTINCT FROM coalesce(s.total,0)
          OR NOT EXISTS (SELECT 1 FROM vidyanidhi.members member WHERE member.society_id=sid AND member.member_number=x.member));
      IF NOT FOUND OR savings_total IS DISTINCT FROM (payload_data->>'savings')::numeric THEN
        RAISE EXCEPTION 'Savings opening balances do not reconcile' USING ERRCODE='23514';
      END IF;
      SELECT jsonb_agg(to_jsonb(v)),sum(amount) FILTER (WHERE side='debit'),sum(amount) FILTER (WHERE side='credit')
      INTO items,total_debit,total_credit
      FROM (VALUES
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
      UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE society_id=sid AND id=journal;
      INSERT INTO vidyanidhi.office_opening_postings VALUES(sid,rev,journal);
      RETURN journal;
    END;
    $post$;
    CREATE OR REPLACE FUNCTION vidyanidhi.post_savings_withdrawal(p_society bigint,p_admin bigint,p_member bigint,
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
            SELECT s.id,s.opening_bdt+coalesce(sum(l.amount_bdt),0) AS total FROM vidyanidhi.savings_accounts s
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
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (30);
END;
$migration$;
COMMIT;
