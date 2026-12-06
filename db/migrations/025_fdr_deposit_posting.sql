BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=25) THEN RETURN; END IF;
    CREATE TABLE vidyanidhi.fdr_deposit_postings (
      society_id bigint NOT NULL,
      contract_id bigint NOT NULL REFERENCES vidyanidhi.term_deposit_contracts(id),
      journal_id bigint NOT NULL,
      PRIMARY KEY (society_id,contract_id),
      UNIQUE (society_id,journal_id),
      FOREIGN KEY (society_id,journal_id) REFERENCES vidyanidhi.journal_entries(society_id,id)
    );
    CREATE TRIGGER fdr_postings_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON vidyanidhi.fdr_deposit_postings
        FOR EACH STATEMENT EXECUTE FUNCTION vidyanidhi.audit_append_only();
    CREATE FUNCTION vidyanidhi.post_fdr_deposit(p_society bigint,p_admin bigint,p_contract bigint)
    RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $post$
    DECLARE
      amount numeric;
      journal bigint;
      today date := (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date;
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_admin
        AND role='admin' AND enabled AND NOT password_change_required FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
      SELECT t.contract_amount INTO amount FROM vidyanidhi.term_deposit_contracts t
        WHERE t.society_id=p_society AND t.id=p_contract AND t.kind='fdr' AND t.policy_id IS NOT NULL
          AND t.opened_on <= today FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Invalid FDR contract' USING ERRCODE='22023'; END IF;
      SELECT journal_id INTO journal FROM vidyanidhi.fdr_deposit_postings WHERE society_id=p_society AND contract_id=p_contract;
      IF FOUND THEN RETURN journal; END IF;
      PERFORM vidyanidhi.lock_cash_day(p_society);
      INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind) VALUES
        (p_society,'cash_on_hand','হাতে নগদ','asset'),(p_society,'fdr_payable','এফডিআর জমা দায়','liability')
        ON CONFLICT (society_id,code) DO NOTHING;
      IF (SELECT count(*) FROM vidyanidhi.ledger_accounts WHERE society_id=p_society AND
          (code,account_kind) IN (('cash_on_hand','asset'),('fdr_payable','liability'))) <> 2 THEN
        RAISE EXCEPTION 'FDR ledger accounts are invalid' USING ERRCODE='23514';
      END IF;
      INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
        VALUES(p_society,today,'এফডিআর মূল নগদ জমা',p_admin) RETURNING id INTO journal;
      INSERT INTO vidyanidhi.journal_lines(society_id,journal_id,line_number,account_code,side,amount_bdt) VALUES
        (p_society,journal,1,'cash_on_hand','debit',amount),(p_society,journal,2,'fdr_payable','credit',amount);
      UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE society_id=p_society AND id=journal;
      INSERT INTO vidyanidhi.fdr_deposit_postings VALUES (p_society,p_contract,journal);
      RETURN journal;
    END;
    $post$;
    REVOKE ALL ON FUNCTION vidyanidhi.post_fdr_deposit(bigint,bigint,bigint) FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (25);
END;
$migration$;
COMMIT;
