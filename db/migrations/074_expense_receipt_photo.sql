BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=74) THEN RETURN; END IF;

    ALTER TABLE vidyanidhi.photo_transfers
      DROP CONSTRAINT photo_transfers_kind_check,
      DROP CONSTRAINT photo_transfer_target_scope,
      ADD CONSTRAINT photo_transfers_kind_check CHECK (kind IN ('member','officer','nid','expense')),
      ADD CONSTRAINT photo_transfer_target_scope CHECK (
        (kind IN ('member','officer') AND target_id IS NOT NULL)
        OR (kind='nid' AND (target_id IS NOT NULL)=profile_flow)
        OR (kind='expense' AND target_id IS NULL AND NOT profile_flow));
    DECLARE
      photo_limit text;
    BEGIN
      SELECT conname INTO STRICT photo_limit FROM pg_constraint
        WHERE conrelid='vidyanidhi.photo_transfers'::regclass AND contype='c'
        AND pg_get_constraintdef(oid) LIKE '%octet_length(photo_bytes)%';
      EXECUTE format('ALTER TABLE vidyanidhi.photo_transfers DROP CONSTRAINT %I',photo_limit);
      ALTER TABLE vidyanidhi.photo_transfers ADD CONSTRAINT photo_transfer_front_limit CHECK (
        photo_bytes IS NULL OR (octet_length(photo_bytes)>0 AND octet_length(photo_bytes) <=
          CASE kind WHEN 'nid' THEN 4000000 WHEN 'expense' THEN 2000000 ELSE 500000 END));
    END;

    -- Expense receipt photo: optional JPG/PNG up to 2 MB, stored with its
    -- type as a pair (both or neither), like the member photo columns.
    ALTER TABLE vidyanidhi.expense_vouchers
      ADD COLUMN receipt_photo bytea,
      ADD COLUMN receipt_photo_type text;
    ALTER TABLE vidyanidhi.expense_vouchers
      ADD CONSTRAINT expense_vouchers_receipt_photo_pair CHECK (
        (receipt_photo IS NULL AND receipt_photo_type IS NULL)
        OR (receipt_photo IS NOT NULL
            AND receipt_photo_type IN ('image/jpeg','image/png')
            AND octet_length(receipt_photo) BETWEEN 1 AND 2000000));

    -- Record one expense with an optional receipt photo. Same rules as the
    -- 070 function (maker-checker above 5000, cash/bank guard, closed-day
    -- guard, audit), plus the photo in the idempotency comparison: the
    -- same request_id with the same figures but a different photo is
    -- refused instead of silently swapping the evidence.
    CREATE FUNCTION vidyanidhi.record_expense(
      p_society bigint,p_actor bigint,p_request uuid,p_day date,p_account text,
      p_method text,p_amount numeric,p_note text,p_photo bytea,p_photo_type text)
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
        OR p_note IS NULL OR char_length(btrim(p_note)) NOT BETWEEN 1 AND 300
        OR (p_photo IS NULL) <> (p_photo_type IS NULL)
        OR (p_photo IS NOT NULL AND (p_photo_type NOT IN ('image/jpeg','image/png')
            OR octet_length(p_photo) NOT BETWEEN 1 AND 2000000)) THEN
        RAISE EXCEPTION 'Invalid expense' USING ERRCODE='22023';
      END IF;
      PERFORM vidyanidhi.lock_cash_day(p_society);
      SELECT * INTO existing FROM vidyanidhi.expense_vouchers
        WHERE society_id=p_society AND request_id=p_request FOR UPDATE;
      IF FOUND THEN
        IF existing.requested_by=p_actor AND existing.entry_day=p_day
          AND existing.account_code=p_account AND existing.payment_method=p_method
          AND existing.amount=p_amount AND existing.note=btrim(p_note)
          AND existing.reverses_id IS NULL
          AND existing.receipt_photo IS NOT DISTINCT FROM p_photo
          AND existing.receipt_photo_type IS NOT DISTINCT FROM p_photo_type THEN
          RETURN existing.id;
        END IF;
        RAISE EXCEPTION 'Request id already used with different figures' USING ERRCODE='23505';
      END IF;
      IF EXISTS (SELECT 1 FROM vidyanidhi.cash_closings
          WHERE society_id=p_society AND business_day>=p_day) THEN
        RAISE EXCEPTION 'This business day is already closed' USING ERRCODE='23514';
      END IF;
      INSERT INTO vidyanidhi.expense_vouchers
        (society_id,request_id,entry_day,account_code,payment_method,amount,note,status,
         requested_by,receipt_photo,receipt_photo_type)
        VALUES(p_society,p_request,p_day,p_account,p_method,p_amount,btrim(p_note),
               'pending',p_actor,p_photo,p_photo_type)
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
    REVOKE ALL ON FUNCTION vidyanidhi.record_expense(
      bigint,bigint,uuid,date,text,text,numeric,text,bytea,text) FROM PUBLIC;

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (74);
END;
$migration$;
COMMIT;
