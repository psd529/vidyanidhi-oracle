BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=24) THEN RETURN; END IF;
    CREATE TABLE vidyanidhi.dps_installment_postings (
      society_id bigint NOT NULL,
      contract_id bigint NOT NULL REFERENCES vidyanidhi.term_deposit_contracts(id),
      installment_number integer NOT NULL CHECK (installment_number > 0),
      journal_id bigint NOT NULL,
      PRIMARY KEY (society_id,contract_id,installment_number),
      UNIQUE (society_id,journal_id),
      FOREIGN KEY (society_id,journal_id) REFERENCES vidyanidhi.journal_entries(society_id,id)
    );
    CREATE TRIGGER dps_postings_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON vidyanidhi.dps_installment_postings
        FOR EACH STATEMENT EXECUTE FUNCTION vidyanidhi.audit_append_only();
    CREATE FUNCTION vidyanidhi.post_dps_installment(p_society bigint,p_admin bigint,p_contract bigint,p_installment integer)
    RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $post$
    DECLARE
      amount numeric;
      months integer;
      opened date;
      journal bigint;
      today date := (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date;
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_admin
        AND role='admin' AND enabled AND NOT password_change_required FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
      SELECT t.contract_amount,t.opened_on,p.term_months INTO amount,opened,months
        FROM vidyanidhi.term_deposit_contracts t JOIN vidyanidhi.term_deposit_policies p
        ON (p.society_id,p.kind,p.id)=(t.society_id,t.kind,t.policy_id)
        WHERE t.society_id=p_society AND t.id=p_contract AND t.kind='dps' FOR UPDATE OF t;
      IF NOT FOUND OR p_installment NOT BETWEEN 1 AND months OR today < opened THEN
        RAISE EXCEPTION 'Invalid DPS installment' USING ERRCODE='22023';
      END IF;
      SELECT journal_id INTO journal FROM vidyanidhi.dps_installment_postings
        WHERE society_id=p_society AND contract_id=p_contract AND installment_number=p_installment;
      IF FOUND THEN RETURN journal; END IF;
      PERFORM vidyanidhi.lock_cash_day(p_society);
      INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind) VALUES
        (p_society,'cash_on_hand','হাতে নগদ','asset'),(p_society,'dps_payable','ডিপিএস জমা দায়','liability')
        ON CONFLICT (society_id,code) DO NOTHING;
      IF (SELECT count(*) FROM vidyanidhi.ledger_accounts WHERE society_id=p_society AND
          (code,account_kind) IN (('cash_on_hand','asset'),('dps_payable','liability'))) <> 2 THEN
        RAISE EXCEPTION 'DPS ledger accounts are invalid' USING ERRCODE='23514';
      END IF;
      INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
        VALUES(p_society,today,'ডিপিএস নগদ কিস্তি',p_admin) RETURNING id INTO journal;
      INSERT INTO vidyanidhi.journal_lines(society_id,journal_id,line_number,account_code,side,amount_bdt) VALUES
        (p_society,journal,1,'cash_on_hand','debit',amount),(p_society,journal,2,'dps_payable','credit',amount);
      UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE society_id=p_society AND id=journal;
      INSERT INTO vidyanidhi.dps_installment_postings VALUES (p_society,p_contract,p_installment,journal);
      RETURN journal;
    END;
    $post$;
    REVOKE ALL ON FUNCTION vidyanidhi.post_dps_installment(bigint,bigint,bigint,integer) FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (24);
END;
$migration$;
COMMIT;
