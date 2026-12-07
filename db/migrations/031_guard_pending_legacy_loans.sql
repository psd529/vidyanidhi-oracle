BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=31) THEN RETURN; END IF;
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
        coalesce(payload_data->>'loan_rows','') ~ '[^[:space:]]' OR
        coalesce(payload_data->>'contract_rows','') ~ '[^[:space:]]' OR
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
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (31);
END;
$migration$;
COMMIT;
