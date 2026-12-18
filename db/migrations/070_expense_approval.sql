BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=70) THEN RETURN; END IF;

    -- Expense vouchers with maker-checker above ৳5,000 (video follow-up).
    -- 065 stays reserved for the D1 arrears branch; this is the next free
    -- version after 069. A voucher at or under the limit posts its journal
    -- immediately; above it the row stays pending (no journal) until a
    -- different admin/manager approves. Rejection needs a reason and never
    -- posts. A posted voucher is never edited or deleted: cancelling it
    -- creates a new reversal voucher whose journal mirrors the original,
    -- and the original is only marked reversed.
    CREATE TABLE vidyanidhi.expense_vouchers (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      society_id bigint NOT NULL,
      request_id uuid NOT NULL,
      entry_day date NOT NULL,
      account_code text NOT NULL CHECK (account_code IN
        ('expense_5101_rent','expense_5102_salary','expense_5103_electricity',
         'expense_5107_travel_repair','expense_other')),
      payment_method text NOT NULL CHECK (payment_method IN ('cash','bank')),
      amount numeric NOT NULL CHECK (amount>0 AND amount<1000000000000 AND amount=round(amount,2)),
      note text NOT NULL CHECK (char_length(btrim(note)) BETWEEN 1 AND 300),
      status text NOT NULL CHECK (status IN ('pending','posted','rejected','reversed')),
      requested_by bigint NOT NULL,
      requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      decided_by bigint,
      decided_at timestamptz,
      decision_note text CHECK (decision_note IS NULL OR char_length(btrim(decision_note)) BETWEEN 1 AND 300),
      journal_id bigint,
      reverses_id bigint,
      reversal_reason text CHECK (reversal_reason IS NULL OR char_length(btrim(reversal_reason)) BETWEEN 1 AND 300),
      reversed_by bigint,
      reversed_at timestamptz,
      UNIQUE (society_id,id),
      UNIQUE (society_id,request_id),
      UNIQUE (society_id,journal_id),
      CHECK ((status='pending' AND journal_id IS NULL AND decided_by IS NULL AND decided_at IS NULL)
          OR (status='posted' AND journal_id IS NOT NULL
              AND (decided_by IS NULL OR decided_by<>requested_by))
          OR (status='rejected' AND journal_id IS NULL AND decided_by IS NOT NULL
              AND decided_at IS NOT NULL AND decision_note IS NOT NULL AND decided_by<>requested_by)
          OR (status='reversed' AND journal_id IS NOT NULL
              AND reversed_by IS NOT NULL AND reversed_at IS NOT NULL)),
      CHECK ((reverses_id IS NULL AND reversal_reason IS NULL)
          OR (reverses_id IS NOT NULL AND reversal_reason IS NOT NULL AND status IN ('pending','posted'))),
      FOREIGN KEY (society_id,requested_by) REFERENCES vidyanidhi.staff_accounts(society_id,id),
      FOREIGN KEY (society_id,decided_by) REFERENCES vidyanidhi.staff_accounts(society_id,id),
      FOREIGN KEY (society_id,reversed_by) REFERENCES vidyanidhi.staff_accounts(society_id,id),
      FOREIGN KEY (society_id,journal_id) REFERENCES vidyanidhi.journal_entries(society_id,id),
      FOREIGN KEY (society_id,reverses_id) REFERENCES vidyanidhi.expense_vouchers(society_id,id)
    );
    CREATE UNIQUE INDEX expense_vouchers_one_reversal
      ON vidyanidhi.expense_vouchers(society_id,reverses_id) WHERE reverses_id IS NOT NULL;
    CREATE INDEX expense_vouchers_pending_recent
      ON vidyanidhi.expense_vouchers(society_id,status,id DESC);

    -- Full event list from 067 plus the five expense events; nothing dropped.
    ALTER TABLE vidyanidhi.audit_events DROP CONSTRAINT audit_events_event_type_check;
    ALTER TABLE vidyanidhi.audit_events ADD CHECK(event_type IN (
      'collection_recorded','savings_posted','loan_submitted','loan_approved','loan_rejected','cash_closed',
      'loan_second_approved','member_status_changed','member_deleted',
      'staff_signed_in','staff_signed_out','staff_locked','officer_created','permission_changed',
      'pin_set','pin_reset','pin_login_failed','officer_switched','officer_switch',
      'officer_password_reset','officer_disabled','officer_enabled',
      'settlement_proposed','settlement_approved','settlement_rejected',
      'expense_recorded','expense_requested','expense_approved','expense_rejected','expense_reversed'
    ));

    -- Posts one balanced journal for a voucher. Caller must already hold
    -- lock_cash_day. Debit the expense head, credit cash_on_hand or the
    -- existing bank_balance account; a reversal swaps the sides. The
    -- paying account must actually hold the amount on the entry day, and
    -- a closed day (or a future day) can never receive the entry.
    CREATE FUNCTION vidyanidhi.post_expense_journal(
      p_society bigint,p_actor bigint,p_voucher bigint,p_reverse boolean)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $post$
    DECLARE
      voucher vidyanidhi.expense_vouchers%ROWTYPE;
      pay_code text;
      pay_label text;
      head_label text;
      balance numeric;
      journal bigint;
      today date := (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date;
    BEGIN
      SELECT * INTO voucher FROM vidyanidhi.expense_vouchers
        WHERE society_id=p_society AND id=p_voucher FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Expense voucher not found' USING ERRCODE='22023'; END IF;
      IF voucher.entry_day>today THEN
        RAISE EXCEPTION 'Expense date is in the future' USING ERRCODE='22023';
      END IF;
      IF EXISTS (SELECT 1 FROM vidyanidhi.cash_closings
          WHERE society_id=p_society AND business_day>=voucher.entry_day) THEN
        RAISE EXCEPTION 'This business day is already closed' USING ERRCODE='23514';
      END IF;
      pay_code := CASE voucher.payment_method WHEN 'bank' THEN 'bank_balance' ELSE 'cash_on_hand' END;
      pay_label := CASE voucher.payment_method WHEN 'bank' THEN 'ব্যাংক স্থিতি' ELSE 'হাতে নগদ' END;
      head_label := CASE voucher.account_code
        WHEN 'expense_5101_rent' THEN '৫১০১ অফিস ভাড়া'
        WHEN 'expense_5102_salary' THEN '৫১০২ বেতন ও ভাতা'
        WHEN 'expense_5103_electricity' THEN '৫১০৩ বিদ্যুৎ বিল'
        WHEN 'expense_5107_travel_repair' THEN '৫১০৭ যাতায়াত/মেরামত'
        ELSE 'অন্যান্য খরচ' END;
      INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind) VALUES
        (p_society,voucher.account_code,head_label,'expense'),
        (p_society,pay_code,pay_label,'asset')
        ON CONFLICT(society_id,code) DO NOTHING;
      IF (SELECT count(*) FROM vidyanidhi.ledger_accounts WHERE society_id=p_society AND
          (code,account_kind) IN ((voucher.account_code,'expense'),(pay_code,'asset')))<>2 THEN
        RAISE EXCEPTION 'Expense ledger not configured' USING ERRCODE='23514';
      END IF;
      IF NOT p_reverse THEN
        SELECT coalesce(sum(CASE WHEN l.side='debit' THEN l.amount_bdt ELSE -l.amount_bdt END),0)
          INTO balance
          FROM vidyanidhi.journal_lines l
          JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(l.society_id,l.journal_id)
          WHERE j.society_id=p_society AND j.posted_at IS NOT NULL
            AND j.entry_day<=voucher.entry_day AND l.account_code=pay_code;
        IF balance<voucher.amount THEN
          RAISE EXCEPTION 'Insufficient cash or bank balance' USING ERRCODE='P0001';
        END IF;
      END IF;
      INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
        VALUES(p_society,voucher.entry_day,
          (CASE WHEN p_reverse THEN 'খরচ বাতিল (উল্টো এন্ট্রি) · ' ELSE 'খরচ · ' END)
            ||'ভাউচার EXP-'||lpad(voucher.id::text,6,'0')||' · '||head_label||' · '||btrim(voucher.note),
          p_actor)
        RETURNING id INTO journal;
      IF p_reverse THEN
        INSERT INTO vidyanidhi.journal_lines VALUES
          (p_society,journal,1,pay_code,'debit',voucher.amount),
          (p_society,journal,2,voucher.account_code,'credit',voucher.amount);
      ELSE
        INSERT INTO vidyanidhi.journal_lines VALUES
          (p_society,journal,1,voucher.account_code,'debit',voucher.amount),
          (p_society,journal,2,pay_code,'credit',voucher.amount);
      END IF;
      UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp()
        WHERE society_id=p_society AND id=journal;
      RETURN journal;
    END;
    $post$;

    -- Record one expense. Idempotent on request_id: the same form resubmitted
    -- returns the same voucher; the same request_id with different figures
    -- is refused instead of silently changing money.
    CREATE FUNCTION vidyanidhi.record_expense(
      p_society bigint,p_actor bigint,p_request uuid,p_day date,p_account text,
      p_method text,p_amount numeric,p_note text)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $record$
    DECLARE
      existing vidyanidhi.expense_vouchers%ROWTYPE;
      voucher bigint;
      journal bigint;
      today date := (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date;
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_actor
        AND enabled AND NOT password_change_required AND role IN ('admin','manager') FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Admin or manager required' USING ERRCODE='42501'; END IF;
      IF p_request IS NULL OR p_day IS NULL OR NOT isfinite(p_day) OR p_day>today
        OR p_account NOT IN ('expense_5101_rent','expense_5102_salary','expense_5103_electricity',
                             'expense_5107_travel_repair','expense_other')
        OR p_method NOT IN ('cash','bank')
        OR p_amount IS NULL OR p_amount<=0 OR p_amount>=1000000000000 OR p_amount<>round(p_amount,2)
        OR p_note IS NULL OR char_length(btrim(p_note)) NOT BETWEEN 1 AND 300 THEN
        RAISE EXCEPTION 'Invalid expense' USING ERRCODE='22023';
      END IF;
      PERFORM vidyanidhi.lock_cash_day(p_society);
      SELECT * INTO existing FROM vidyanidhi.expense_vouchers
        WHERE society_id=p_society AND request_id=p_request FOR UPDATE;
      IF FOUND THEN
        IF existing.requested_by=p_actor AND existing.entry_day=p_day
          AND existing.account_code=p_account AND existing.payment_method=p_method
          AND existing.amount=p_amount AND existing.note=btrim(p_note)
          AND existing.reverses_id IS NULL THEN
          RETURN existing.id;
        END IF;
        RAISE EXCEPTION 'Request id already used with different figures' USING ERRCODE='23505';
      END IF;
      IF EXISTS (SELECT 1 FROM vidyanidhi.cash_closings
          WHERE society_id=p_society AND business_day>=p_day) THEN
        RAISE EXCEPTION 'This business day is already closed' USING ERRCODE='23514';
      END IF;
      INSERT INTO vidyanidhi.expense_vouchers
        (society_id,request_id,entry_day,account_code,payment_method,amount,note,status,requested_by)
        VALUES(p_society,p_request,p_day,p_account,p_method,p_amount,btrim(p_note),
               'pending',p_actor)
        RETURNING id INTO voucher;
      IF p_amount<=5000 THEN
        journal := vidyanidhi.post_expense_journal(p_society,p_actor,voucher,false);
        UPDATE vidyanidhi.expense_vouchers SET status='posted',journal_id=journal
          WHERE society_id=p_society AND id=voucher;
        INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
          VALUES(p_society,p_actor,'expense_recorded',voucher::text);
      ELSE
        INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
          VALUES(p_society,p_actor,'expense_requested',voucher::text);
      END IF;
      RETURN voucher;
    END;
    $record$;

    CREATE FUNCTION vidyanidhi.approve_expense(p_society bigint,p_actor bigint,p_voucher bigint)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $approve$
    DECLARE
      voucher vidyanidhi.expense_vouchers%ROWTYPE;
      journal bigint;
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_actor
        AND enabled AND NOT password_change_required AND role IN ('admin','manager') FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Admin or manager required' USING ERRCODE='42501'; END IF;
      PERFORM vidyanidhi.lock_cash_day(p_society);
      SELECT * INTO voucher FROM vidyanidhi.expense_vouchers
        WHERE society_id=p_society AND id=p_voucher FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Expense voucher not found' USING ERRCODE='22023'; END IF;
      IF voucher.status='posted' AND voucher.decided_by=p_actor THEN RETURN voucher.journal_id; END IF;
      IF voucher.status<>'pending' THEN
        RAISE EXCEPTION 'Expense already decided' USING ERRCODE='23505';
      END IF;
      IF voucher.requested_by=p_actor THEN
        RAISE EXCEPTION 'The requester cannot approve their own expense' USING ERRCODE='P0011';
      END IF;
      journal := vidyanidhi.post_expense_journal(p_society,p_actor,p_voucher,false);
      UPDATE vidyanidhi.expense_vouchers
        SET status='posted',decided_by=p_actor,decided_at=clock_timestamp(),journal_id=journal
        WHERE society_id=p_society AND id=p_voucher;
      INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
        VALUES(p_society,p_actor,'expense_approved',p_voucher::text);
      RETURN journal;
    END;
    $approve$;

    CREATE FUNCTION vidyanidhi.reject_expense(
      p_society bigint,p_actor bigint,p_voucher bigint,p_note text)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $reject$
    DECLARE
      voucher vidyanidhi.expense_vouchers%ROWTYPE;
      cleaned text := nullif(btrim(p_note),'');
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_actor
        AND enabled AND NOT password_change_required AND role IN ('admin','manager') FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Admin or manager required' USING ERRCODE='42501'; END IF;
      IF cleaned IS NULL OR char_length(cleaned)>300 THEN
        RAISE EXCEPTION 'A rejection reason is required' USING ERRCODE='22023';
      END IF;
      SELECT * INTO voucher FROM vidyanidhi.expense_vouchers
        WHERE society_id=p_society AND id=p_voucher FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Expense voucher not found' USING ERRCODE='22023'; END IF;
      IF voucher.status='rejected' AND voucher.decided_by=p_actor
        AND voucher.decision_note=cleaned THEN RETURN voucher.id; END IF;
      IF voucher.status<>'pending' THEN
        RAISE EXCEPTION 'Expense already decided' USING ERRCODE='23505';
      END IF;
      IF voucher.requested_by=p_actor THEN
        RAISE EXCEPTION 'The requester cannot decide their own expense' USING ERRCODE='P0011';
      END IF;
      UPDATE vidyanidhi.expense_vouchers
        SET status='rejected',decided_by=p_actor,decided_at=clock_timestamp(),decision_note=cleaned
        WHERE society_id=p_society AND id=p_voucher;
      INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
        VALUES(p_society,p_actor,'expense_rejected',p_voucher::text);
      RETURN voucher.id;
    END;
    $reject$;

    -- Cancel a posted expense with a mirror entry on today's open day.
    -- The original journal stays untouched; the reversal is its own voucher.
    CREATE FUNCTION vidyanidhi.reverse_expense(
      p_society bigint,p_actor bigint,p_voucher bigint,p_request uuid,p_reason text)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $reverse$
    DECLARE
      original vidyanidhi.expense_vouchers%ROWTYPE;
      existing vidyanidhi.expense_vouchers%ROWTYPE;
      reversal bigint;
      journal bigint;
      cleaned text := nullif(btrim(p_reason),'');
      today date := (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date;
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_actor
        AND enabled AND NOT password_change_required AND role IN ('admin','manager') FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Admin or manager required' USING ERRCODE='42501'; END IF;
      IF p_request IS NULL OR cleaned IS NULL OR char_length(cleaned)>300 THEN
        RAISE EXCEPTION 'A reversal reason is required' USING ERRCODE='22023';
      END IF;
      PERFORM vidyanidhi.lock_cash_day(p_society);
      SELECT * INTO existing FROM vidyanidhi.expense_vouchers
        WHERE society_id=p_society AND request_id=p_request FOR UPDATE;
      IF FOUND THEN
        IF existing.reverses_id=p_voucher AND existing.requested_by=p_actor
          AND existing.reversal_reason=cleaned THEN RETURN existing.id; END IF;
        RAISE EXCEPTION 'Request id already used with different figures' USING ERRCODE='23505';
      END IF;
      SELECT * INTO original FROM vidyanidhi.expense_vouchers
        WHERE society_id=p_society AND id=p_voucher FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Expense voucher not found' USING ERRCODE='22023'; END IF;
      IF original.status<>'posted' OR original.reverses_id IS NOT NULL THEN
        RAISE EXCEPTION 'Only a posted expense can be reversed' USING ERRCODE='23505';
      END IF;
      INSERT INTO vidyanidhi.expense_vouchers
        (society_id,request_id,entry_day,account_code,payment_method,amount,note,status,
         requested_by,reverses_id,reversal_reason)
        VALUES(p_society,p_request,today,original.account_code,original.payment_method,
               original.amount,left('বাতিল: '||original.note,300),'pending',p_actor,p_voucher,cleaned)
        RETURNING id INTO reversal;
      journal := vidyanidhi.post_expense_journal(p_society,p_actor,reversal,true);
      UPDATE vidyanidhi.expense_vouchers SET status='posted',journal_id=journal
        WHERE society_id=p_society AND id=reversal;
      UPDATE vidyanidhi.expense_vouchers
        SET status='reversed',reversed_by=p_actor,reversed_at=clock_timestamp()
        WHERE society_id=p_society AND id=p_voucher;
      INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
        VALUES(p_society,p_actor,'expense_reversed',p_voucher::text);
      RETURN reversal;
    END;
    $reverse$;

    REVOKE ALL ON FUNCTION vidyanidhi.post_expense_journal(bigint,bigint,bigint,boolean) FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.record_expense(bigint,bigint,uuid,date,text,text,numeric,text) FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.approve_expense(bigint,bigint,bigint) FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.reject_expense(bigint,bigint,bigint,text) FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.reverse_expense(bigint,bigint,bigint,uuid,text) FROM PUBLIC;
    REVOKE ALL ON TABLE vidyanidhi.expense_vouchers FROM PUBLIC;

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (70);
END;
$migration$;
COMMIT;
