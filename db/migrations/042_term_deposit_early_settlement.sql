BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=42) THEN RETURN; END IF;

    CREATE OR REPLACE FUNCTION vidyanidhi.post_term_deposit_settlement(sid bigint,aid bigint,cid bigint,verified_profit numeric,doc text)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $post$
    DECLARE
      contract vidyanidhi.term_deposit_contracts%ROWTYPE;
      previous vidyanidhi.term_deposit_settlements%ROWTYPE;
      periods integer;
      paid_installments integer;
      early_mode text;
      early boolean;
      principal_amount numeric;
      cash_balance numeric;
      liability_code text;
      journal bigint;
      today date := (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date;
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=sid AND id=aid AND enabled
        AND NOT password_change_required AND role='admin' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
      IF verified_profit IS NULL OR verified_profit<0 OR verified_profit<>round(verified_profit,2)
        OR verified_profit>=1000000000000 OR doc IS NULL OR char_length(btrim(doc)) NOT BETWEEN 1 AND 120 THEN
        RAISE EXCEPTION 'Invalid approved settlement' USING ERRCODE='22023';
      END IF;
      SELECT * INTO contract FROM vidyanidhi.term_deposit_contracts WHERE society_id=sid AND id=cid FOR UPDATE;
      IF NOT FOUND OR contract.policy_id IS NULL THEN
        RAISE EXCEPTION 'A funded contract with a policy is required' USING ERRCODE='22023';
      END IF;
      SELECT * INTO previous FROM vidyanidhi.term_deposit_settlements WHERE society_id=sid AND contract_id=cid;
      IF FOUND THEN
        IF previous.profit=verified_profit AND previous.reference=btrim(doc) THEN RETURN previous.journal_id; END IF;
        RAISE EXCEPTION 'Contract already settled' USING ERRCODE='23505';
      END IF;
      SELECT p.term_months,p.early_mode INTO STRICT periods,early_mode
        FROM vidyanidhi.term_deposit_policies p WHERE p.society_id=sid AND p.id=contract.policy_id;
      early:=today<contract.matures_on;
      IF early AND (early_mode='blocked' OR (early_mode='principal_only' AND verified_profit<>0)) THEN
        RAISE EXCEPTION 'Early settlement violates the contract policy' USING ERRCODE='22023';
      END IF;
      IF contract.kind='fdr' THEN
        IF NOT EXISTS(SELECT 1 FROM vidyanidhi.fdr_deposit_postings WHERE society_id=sid AND contract_id=cid) THEN
          RAISE EXCEPTION 'FDR principal not posted' USING ERRCODE='22023';
        END IF;
        liability_code:='fdr_payable'; principal_amount:=contract.contract_amount;
      ELSE
        SELECT count(*) INTO paid_installments
          FROM vidyanidhi.dps_installment_postings WHERE society_id=sid AND contract_id=cid;
        IF paid_installments=0 OR (NOT early AND paid_installments<>periods) THEN
          RAISE EXCEPTION 'DPS installments are incomplete' USING ERRCODE='22023';
        END IF;
        liability_code:='dps_payable'; principal_amount:=contract.contract_amount*paid_installments;
      END IF;
      PERFORM vidyanidhi.lock_cash_day(sid);
      SELECT coalesce(sum(CASE WHEN l.side='debit' THEN l.amount_bdt ELSE -l.amount_bdt END),0) INTO cash_balance
        FROM vidyanidhi.journal_lines l JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(l.society_id,l.journal_id)
        WHERE j.society_id=sid AND j.posted_at IS NOT NULL AND j.entry_day<=today AND l.account_code='cash_on_hand';
      IF cash_balance<principal_amount+verified_profit OR principal_amount+verified_profit>=1000000000000 THEN
        RAISE EXCEPTION 'Insufficient cash or excessive total' USING ERRCODE='P0001';
      END IF;
      INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind)
        VALUES(sid,'term_deposit_profit_expense','মেয়াদি সঞ্চয়ের লাভ ব্যয়','expense') ON CONFLICT(society_id,code) DO NOTHING;
      IF (SELECT count(*) FROM vidyanidhi.ledger_accounts WHERE society_id=sid AND (code,account_kind) IN
        ((liability_code,'liability'),('cash_on_hand','asset'),('term_deposit_profit_expense','expense')))<>3 THEN
        RAISE EXCEPTION 'Settlement ledger not configured' USING ERRCODE='23514';
      END IF;
      INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
        VALUES(sid,today,(CASE WHEN early THEN 'মেয়াদি সঞ্চয়ের আগাম নিষ্পত্তি · ' ELSE 'মেয়াদি সঞ্চয়ের মেয়াদপূর্তি · ' END)||contract.reference,aid) RETURNING id INTO journal;
      INSERT INTO vidyanidhi.journal_lines VALUES (sid,journal,1,liability_code,'debit',principal_amount),
        (sid,journal,3,'cash_on_hand','credit',principal_amount+verified_profit);
      IF verified_profit>0 THEN
        INSERT INTO vidyanidhi.journal_lines VALUES(sid,journal,2,'term_deposit_profit_expense','debit',verified_profit);
      END IF;
      UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE society_id=sid AND id=journal;
      INSERT INTO vidyanidhi.term_deposit_settlements VALUES(sid,cid,journal,principal_amount,verified_profit,btrim(doc));
      RETURN journal;
    END;
    $post$;

    CREATE OR REPLACE FUNCTION vidyanidhi.post_dps_installment(p_society bigint,p_admin bigint,p_contract bigint,p_installment integer)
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
      IF EXISTS (SELECT 1 FROM vidyanidhi.term_deposit_settlements
          WHERE society_id=p_society AND contract_id=p_contract) THEN
        RAISE EXCEPTION 'DPS contract is settled' USING ERRCODE='22023';
      END IF;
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

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (42);
END;
$migration$;
COMMIT;
