BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=27) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.monthly_payables ADD UNIQUE (society_id,id);
    CREATE TABLE vidyanidhi.monthly_payable_postings (
      society_id bigint NOT NULL,
      payable_id bigint NOT NULL,
      journal_id bigint NOT NULL,
      PRIMARY KEY (society_id,payable_id),
      UNIQUE (society_id,journal_id),
      FOREIGN KEY (society_id,payable_id) REFERENCES vidyanidhi.monthly_payables(society_id,id),
      FOREIGN KEY (society_id,journal_id) REFERENCES vidyanidhi.journal_entries(society_id,id)
    );
    CREATE TRIGGER monthly_payable_postings_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON vidyanidhi.monthly_payable_postings
        FOR EACH STATEMENT EXECUTE FUNCTION vidyanidhi.audit_append_only();
    CREATE FUNCTION vidyanidhi.post_monthly_payable(p_society bigint,p_admin bigint,p_payable bigint)
    RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $post$
    DECLARE
      obligation vidyanidhi.monthly_payables%ROWTYPE;
      journal bigint;
      cash_balance numeric;
      debt_balance numeric;
      today date := (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date;
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_admin
        AND role='admin' AND enabled AND NOT password_change_required FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
      SELECT * INTO obligation FROM vidyanidhi.monthly_payables WHERE society_id=p_society AND id=p_payable FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Monthly payable not found' USING ERRCODE='22023'; END IF;
      SELECT journal_id INTO journal FROM vidyanidhi.monthly_payable_postings WHERE society_id=p_society AND payable_id=p_payable;
      IF FOUND THEN RETURN journal; END IF;
      PERFORM vidyanidhi.lock_cash_day(p_society);
      SELECT coalesce(sum(CASE WHEN l.side='debit' THEN l.amount_bdt ELSE -l.amount_bdt END) FILTER (WHERE l.account_code='cash_on_hand'),0),
             coalesce(sum(CASE WHEN l.side='credit' THEN l.amount_bdt ELSE -l.amount_bdt END) FILTER (WHERE l.account_code='society_borrowings_payable'),0)
        INTO cash_balance,debt_balance
        FROM vidyanidhi.journal_lines l JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(l.society_id,l.journal_id)
        WHERE j.society_id=p_society AND j.posted_at IS NOT NULL AND j.entry_day<=today
          AND l.account_code IN ('cash_on_hand','society_borrowings_payable');
      IF cash_balance < obligation.principal+obligation.expense OR debt_balance < obligation.principal THEN
        RAISE EXCEPTION 'Insufficient cash or borrowing balance' USING ERRCODE='P0001';
      END IF;
      INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind) VALUES
        (p_society,'cash_on_hand','হাতে নগদ','asset'),
        (p_society,'society_borrowings_payable','সমিতির ঋণ দায়','liability'),
        (p_society,'society_installment_expense','সমিতির কিস্তির সুদ ও খরচ','expense')
        ON CONFLICT (society_id,code) DO NOTHING;
      IF (SELECT count(*) FROM vidyanidhi.ledger_accounts WHERE society_id=p_society AND (code,account_kind) IN
          (('cash_on_hand','asset'),('society_borrowings_payable','liability'),('society_installment_expense','expense'))) <> 3 THEN
        RAISE EXCEPTION 'Payable ledger accounts are invalid' USING ERRCODE='23514';
      END IF;
      INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
        VALUES(p_society,today,'সমিতির কিস্তি পরিশোধ · ' || obligation.reference,p_admin) RETURNING id INTO journal;
      IF obligation.principal > 0 THEN
        INSERT INTO vidyanidhi.journal_lines VALUES (p_society,journal,1,'society_borrowings_payable','debit',obligation.principal);
      END IF;
      IF obligation.expense > 0 THEN
        INSERT INTO vidyanidhi.journal_lines VALUES (p_society,journal,2,'society_installment_expense','debit',obligation.expense);
      END IF;
      INSERT INTO vidyanidhi.journal_lines VALUES (p_society,journal,3,'cash_on_hand','credit',obligation.principal+obligation.expense);
      UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE society_id=p_society AND id=journal;
      INSERT INTO vidyanidhi.monthly_payable_postings VALUES (p_society,p_payable,journal);
      RETURN journal;
    END;
    $post$;
    REVOKE ALL ON FUNCTION vidyanidhi.post_monthly_payable(bigint,bigint,bigint) FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (27);
END;
$migration$;
COMMIT;
