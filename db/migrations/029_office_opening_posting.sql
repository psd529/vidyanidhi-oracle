BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=29) THEN RETURN; END IF;
    CREATE TABLE vidyanidhi.office_opening_postings (
      society_id bigint PRIMARY KEY,
      revision uuid NOT NULL,
      journal_id bigint NOT NULL,
      FOREIGN KEY(society_id,journal_id) REFERENCES vidyanidhi.journal_entries(society_id,id)
    );
    CREATE FUNCTION vidyanidhi.post_office_opening(sid bigint,aid bigint,rev uuid)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $post$
    DECLARE
      payload_data jsonb;
      opening_day date;
      journal bigint;
      total_debit numeric;
      total_credit numeric;
      items jsonb;
      item record;
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=sid AND id=aid AND enabled
        AND NOT password_change_required AND role='admin' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
      PERFORM vidyanidhi.lock_cash_day(sid);
      SELECT journal_id INTO journal FROM vidyanidhi.office_opening_postings WHERE society_id=sid AND revision=rev;
      IF FOUND THEN RETURN journal; END IF;
      SELECT payload INTO payload_data FROM vidyanidhi.opening_balance_drafts WHERE society_id=sid AND revision=rev FOR SHARE;
      IF NOT FOUND OR coalesce(btrim(payload_data->>'member_rows'),'')<>'' OR
        coalesce((payload_data->>'receivables')::numeric,-1)<>0 OR coalesce((payload_data->>'savings')::numeric,-1)<>0 OR
        EXISTS (SELECT 1 FROM vidyanidhi.journal_entries WHERE society_id=sid) OR
        EXISTS (SELECT 1 FROM vidyanidhi.member_collections WHERE society_id=sid) OR
        EXISTS (SELECT 1 FROM vidyanidhi.office_opening_postings WHERE society_id=sid) THEN
        RAISE EXCEPTION 'Opening draft, member balances or existing activity blocked posting' USING ERRCODE='23514';
      END IF;
      opening_day := (payload_data->>'day')::date;
      IF opening_day IS NULL OR opening_day > (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date THEN
        RAISE EXCEPTION 'Invalid opening date' USING ERRCODE='22023';
      END IF;
      SELECT jsonb_agg(to_jsonb(v)),sum(amount) FILTER (WHERE side='debit'),sum(amount) FILTER (WHERE side='credit')
      INTO items,total_debit,total_credit
      FROM (VALUES
        (1,'cash_on_hand','হাতে নগদ','asset','debit',(payload_data->>'cash')::numeric),
        (2,'bank_balance','ব্যাংক স্থিতি','asset','debit',(payload_data->>'bank')::numeric),
        (3,'opening_other_assets','অন্যান্য সম্পদ','asset','debit',(payload_data->>'other_assets')::numeric),
        (4,'society_borrowings_payable','সমিতির ঋণ দায়','liability','credit',(payload_data->>'borrowings')::numeric),
        (5,'opening_other_liabilities','অন্যান্য দায়','liability','credit',(payload_data->>'other_liabilities')::numeric),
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
      UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE society_id=sid AND id=journal;
      INSERT INTO vidyanidhi.office_opening_postings VALUES(sid,rev,journal);
      RETURN journal;
    END;
    $post$;
    REVOKE ALL ON FUNCTION vidyanidhi.post_office_opening(bigint,bigint,uuid) FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (29);
END;
$migration$;
COMMIT;
