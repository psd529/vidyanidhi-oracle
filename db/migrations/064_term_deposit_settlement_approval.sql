BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=64) THEN RETURN; END IF;

    -- Maker-checker settlement proposals. A proposal never posts a journal;
    -- only a different admin/manager approving it posts the settlement.
    CREATE TABLE vidyanidhi.term_deposit_settlement_proposals (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      society_id bigint NOT NULL,
      contract_id bigint NOT NULL,
      principal numeric NOT NULL CHECK (principal>0),
      profit numeric NOT NULL CHECK (profit>=0 AND profit=round(profit,2)),
      cap_amount numeric NOT NULL CHECK (cap_amount>=0 AND cap_amount=round(cap_amount,2) AND profit<=cap_amount),
      reference text NOT NULL CHECK (char_length(btrim(reference)) BETWEEN 1 AND 120),
      proposed_by bigint NOT NULL,
      proposed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      decided_by bigint,
      decided_at timestamptz,
      decision_note text CHECK (decision_note IS NULL OR char_length(btrim(decision_note)) BETWEEN 1 AND 300),
      journal_id bigint,
      UNIQUE (society_id,id),
      CHECK ((status='pending' AND decided_by IS NULL AND decided_at IS NULL AND journal_id IS NULL)
          OR (status='approved' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND journal_id IS NOT NULL AND decided_by<>proposed_by)
          OR (status='rejected' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND journal_id IS NULL AND decided_by<>proposed_by)),
      FOREIGN KEY (society_id,contract_id) REFERENCES vidyanidhi.term_deposit_contracts(society_id,id),
      FOREIGN KEY (society_id,proposed_by) REFERENCES vidyanidhi.staff_accounts(society_id,id),
      FOREIGN KEY (society_id,decided_by) REFERENCES vidyanidhi.staff_accounts(society_id,id),
      FOREIGN KEY (society_id,journal_id) REFERENCES vidyanidhi.journal_entries(society_id,id)
    );
    CREATE UNIQUE INDEX term_deposit_settlement_one_pending
      ON vidyanidhi.term_deposit_settlement_proposals(society_id,contract_id) WHERE status='pending';
    CREATE INDEX term_deposit_settlement_pending_recent
      ON vidyanidhi.term_deposit_settlement_proposals(society_id,status,id DESC);

    ALTER TABLE vidyanidhi.audit_events DROP CONSTRAINT audit_events_event_type_check;
    ALTER TABLE vidyanidhi.audit_events ADD CHECK(event_type IN (
      'collection_recorded','savings_posted','loan_submitted','loan_approved','loan_rejected','cash_closed',
      'loan_second_approved','member_status_changed','member_deleted',
      'staff_signed_in','staff_signed_out','officer_created','permission_changed',
      'pin_set','pin_reset','pin_login_failed','officer_switched',
      'officer_password_reset','officer_disabled','officer_enabled',
      'settlement_proposed','settlement_approved','settlement_rejected'
    ));

    -- Current principal and the hard profit cap for one contract.
    -- Cap = floor to paisa of SUM over every posted deposit tranche of
    --   tranche_amount * annual_rate/100 * days_held/365
    -- where days_held runs from that tranche's journal entry day to today
    -- (Asia/Dhaka). FDR has one tranche; each DPS installment is its own
    -- tranche, so money deposited later earns cap only for the days the
    -- society actually held it. Early principal_only forces cap 0, and a
    -- 0% policy rate forces cap 0.
    CREATE FUNCTION vidyanidhi.term_deposit_settlement_terms(p_society bigint,p_contract bigint)
    RETURNS TABLE(principal numeric,cap_amount numeric,early boolean,liability_code text,contract_reference text)
    LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $terms$
    DECLARE
      contract vidyanidhi.term_deposit_contracts%ROWTYPE;
      periods integer;
      paid_installments integer;
      rate numeric;
      mode text;
      today date := (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date;
    BEGIN
      SELECT * INTO contract FROM vidyanidhi.term_deposit_contracts
        WHERE society_id=p_society AND id=p_contract FOR UPDATE;
      IF NOT FOUND OR contract.policy_id IS NULL THEN
        RAISE EXCEPTION 'A funded contract with a policy is required' USING ERRCODE='22023';
      END IF;
      IF EXISTS (SELECT 1 FROM vidyanidhi.term_deposit_settlements
          WHERE society_id=p_society AND contract_id=p_contract) THEN
        RAISE EXCEPTION 'Contract already settled' USING ERRCODE='23505';
      END IF;
      SELECT p.term_months,p.early_mode,p.annual_rate INTO STRICT periods,mode,rate
        FROM vidyanidhi.term_deposit_policies p
        WHERE p.society_id=p_society AND p.id=contract.policy_id AND p.kind=contract.kind;
      early := today<contract.matures_on;
      IF early AND mode='blocked' THEN
        RAISE EXCEPTION 'Early settlement violates the contract policy' USING ERRCODE='22023';
      END IF;
      IF contract.kind='fdr' THEN
        IF NOT EXISTS(SELECT 1 FROM vidyanidhi.fdr_deposit_postings
            WHERE society_id=p_society AND contract_id=p_contract) THEN
          RAISE EXCEPTION 'FDR principal not posted' USING ERRCODE='22023';
        END IF;
        liability_code := 'fdr_payable';
      ELSE
        SELECT count(*) INTO paid_installments FROM vidyanidhi.dps_installment_postings
          WHERE society_id=p_society AND contract_id=p_contract;
        IF paid_installments=0 OR (NOT early AND paid_installments<>periods) THEN
          RAISE EXCEPTION 'DPS installments are incomplete' USING ERRCODE='22023';
        END IF;
        liability_code := 'dps_payable';
      END IF;
      SELECT coalesce(sum(t.amount),0),
             CASE WHEN early AND mode='principal_only' THEN 0
                  ELSE floor(coalesce(sum(t.amount*rate/100*greatest(today-t.entry_day,0)/365),0)*100)/100 END
        INTO principal,cap_amount
        FROM (
          SELECT contract.contract_amount AS amount,j.entry_day
            FROM vidyanidhi.fdr_deposit_postings f
            JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(f.society_id,f.journal_id)
            WHERE f.society_id=p_society AND f.contract_id=p_contract AND contract.kind='fdr'
          UNION ALL
          SELECT contract.contract_amount,j.entry_day
            FROM vidyanidhi.dps_installment_postings d
            JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(d.society_id,d.journal_id)
            WHERE d.society_id=p_society AND d.contract_id=p_contract AND contract.kind='dps'
        ) t;
      IF principal<=0 THEN
        RAISE EXCEPTION 'A funded contract with a policy is required' USING ERRCODE='22023';
      END IF;
      contract_reference := contract.reference;
      RETURN NEXT;
    END;
    $terms$;

    CREATE FUNCTION vidyanidhi.propose_term_deposit_settlement(
      p_society bigint,p_actor bigint,p_contract bigint,p_profit numeric,p_doc text)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $propose$
    DECLARE
      terms record;
      pending vidyanidhi.term_deposit_settlement_proposals%ROWTYPE;
      proposal bigint;
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_actor
        AND enabled AND NOT password_change_required AND role IN ('admin','manager') FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Admin or manager required' USING ERRCODE='42501'; END IF;
      IF p_profit IS NULL OR p_profit<0 OR p_profit<>round(p_profit,2)
        OR p_profit>=1000000000000 OR p_doc IS NULL OR char_length(btrim(p_doc)) NOT BETWEEN 1 AND 120 THEN
        RAISE EXCEPTION 'Invalid settlement proposal' USING ERRCODE='22023';
      END IF;
      SELECT * INTO terms FROM vidyanidhi.term_deposit_settlement_terms(p_society,p_contract);
      IF p_profit>terms.cap_amount THEN
        RAISE EXCEPTION 'Profit exceeds the policy cap' USING ERRCODE='P0010';
      END IF;
      SELECT * INTO pending FROM vidyanidhi.term_deposit_settlement_proposals
        WHERE society_id=p_society AND contract_id=p_contract AND status='pending' FOR UPDATE;
      IF FOUND THEN
        IF pending.proposed_by=p_actor AND pending.profit=p_profit AND pending.reference=btrim(p_doc)
          THEN RETURN pending.id; END IF;
        RAISE EXCEPTION 'A settlement proposal is already pending' USING ERRCODE='23505';
      END IF;
      INSERT INTO vidyanidhi.term_deposit_settlement_proposals
        (society_id,contract_id,principal,profit,cap_amount,reference,proposed_by)
        VALUES (p_society,p_contract,terms.principal,p_profit,terms.cap_amount,btrim(p_doc),p_actor)
        RETURNING id INTO proposal;
      INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
        VALUES (p_society,p_actor,'settlement_proposed',proposal::text);
      RETURN proposal;
    END;
    $propose$;

    CREATE FUNCTION vidyanidhi.approve_term_deposit_settlement(
      p_society bigint,p_actor bigint,p_proposal bigint)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $approve$
    DECLARE
      proposal vidyanidhi.term_deposit_settlement_proposals%ROWTYPE;
      terms record;
      cash_balance numeric;
      journal bigint;
      today date := (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date;
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_actor
        AND enabled AND NOT password_change_required AND role IN ('admin','manager') FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Admin or manager required' USING ERRCODE='42501'; END IF;
      SELECT * INTO proposal FROM vidyanidhi.term_deposit_settlement_proposals
        WHERE society_id=p_society AND id=p_proposal FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Settlement proposal not found' USING ERRCODE='22023'; END IF;
      IF proposal.status='approved' AND proposal.decided_by=p_actor THEN RETURN proposal.journal_id; END IF;
      IF proposal.status<>'pending' THEN
        RAISE EXCEPTION 'Settlement proposal already decided' USING ERRCODE='23505';
      END IF;
      IF proposal.proposed_by=p_actor THEN
        RAISE EXCEPTION 'The proposer cannot approve their own settlement' USING ERRCODE='P0011';
      END IF;
      SELECT * INTO terms FROM vidyanidhi.term_deposit_settlement_terms(p_society,proposal.contract_id);
      IF terms.principal<>proposal.principal THEN
        RAISE EXCEPTION 'Principal changed since the proposal' USING ERRCODE='P0012';
      END IF;
      IF proposal.profit>terms.cap_amount THEN
        RAISE EXCEPTION 'Profit exceeds the policy cap' USING ERRCODE='P0010';
      END IF;
      PERFORM vidyanidhi.lock_cash_day(p_society);
      SELECT coalesce(sum(CASE WHEN l.side='debit' THEN l.amount_bdt ELSE -l.amount_bdt END),0) INTO cash_balance
        FROM vidyanidhi.journal_lines l JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(l.society_id,l.journal_id)
        WHERE j.society_id=p_society AND j.posted_at IS NOT NULL AND j.entry_day<=today AND l.account_code='cash_on_hand';
      IF cash_balance<proposal.principal+proposal.profit OR proposal.principal+proposal.profit>=1000000000000 THEN
        RAISE EXCEPTION 'Insufficient cash or excessive total' USING ERRCODE='P0001';
      END IF;
      INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind)
        VALUES(p_society,'term_deposit_profit_expense','মেয়াদি সঞ্চয়ের লাভ ব্যয়','expense')
        ON CONFLICT(society_id,code) DO NOTHING;
      IF (SELECT count(*) FROM vidyanidhi.ledger_accounts WHERE society_id=p_society AND (code,account_kind) IN
        ((terms.liability_code,'liability'),('cash_on_hand','asset'),('term_deposit_profit_expense','expense')))<>3 THEN
        RAISE EXCEPTION 'Settlement ledger not configured' USING ERRCODE='23514';
      END IF;
      INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
        VALUES(p_society,today,(CASE WHEN terms.early THEN 'মেয়াদি সঞ্চয়ের আগাম নিষ্পত্তি · ' ELSE 'মেয়াদি সঞ্চয়ের মেয়াদপূর্তি · ' END)||terms.contract_reference,p_actor)
        RETURNING id INTO journal;
      INSERT INTO vidyanidhi.journal_lines VALUES (p_society,journal,1,terms.liability_code,'debit',proposal.principal),
        (p_society,journal,3,'cash_on_hand','credit',proposal.principal+proposal.profit);
      IF proposal.profit>0 THEN
        INSERT INTO vidyanidhi.journal_lines VALUES(p_society,journal,2,'term_deposit_profit_expense','debit',proposal.profit);
      END IF;
      UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp()
        WHERE society_id=p_society AND id=journal;
      INSERT INTO vidyanidhi.term_deposit_settlements
        VALUES(p_society,proposal.contract_id,journal,proposal.principal,proposal.profit,proposal.reference);
      UPDATE vidyanidhi.term_deposit_settlement_proposals
        SET status='approved',decided_by=p_actor,decided_at=clock_timestamp(),journal_id=journal
        WHERE society_id=p_society AND id=p_proposal;
      INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
        VALUES (p_society,p_actor,'settlement_approved',p_proposal::text);
      RETURN journal;
    END;
    $approve$;

    CREATE FUNCTION vidyanidhi.reject_term_deposit_settlement(
      p_society bigint,p_actor bigint,p_proposal bigint,p_note text)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $reject$
    DECLARE
      proposal vidyanidhi.term_deposit_settlement_proposals%ROWTYPE;
      cleaned text := nullif(btrim(p_note),'');
    BEGIN
      PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_actor
        AND enabled AND NOT password_change_required AND role IN ('admin','manager') FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Admin or manager required' USING ERRCODE='42501'; END IF;
      IF cleaned IS NULL OR char_length(cleaned)>300 THEN
        RAISE EXCEPTION 'A rejection reason is required' USING ERRCODE='22023';
      END IF;
      SELECT * INTO proposal FROM vidyanidhi.term_deposit_settlement_proposals
        WHERE society_id=p_society AND id=p_proposal FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Settlement proposal not found' USING ERRCODE='22023'; END IF;
      IF proposal.status='rejected' AND proposal.decided_by=p_actor
        AND proposal.decision_note=cleaned THEN RETURN proposal.id; END IF;
      IF proposal.status<>'pending' THEN
        RAISE EXCEPTION 'Settlement proposal already decided' USING ERRCODE='23505';
      END IF;
      IF proposal.proposed_by=p_actor THEN
        RAISE EXCEPTION 'The proposer cannot decide their own settlement' USING ERRCODE='P0011';
      END IF;
      UPDATE vidyanidhi.term_deposit_settlement_proposals
        SET status='rejected',decided_by=p_actor,decided_at=clock_timestamp(),decision_note=cleaned
        WHERE society_id=p_society AND id=p_proposal;
      INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
        VALUES (p_society,p_actor,'settlement_rejected',p_proposal::text);
      RETURN proposal.id;
    END;
    $reject$;

    -- The old one-step posting path is closed: nobody can bypass the cap or
    -- the second approval by calling it directly. Already-settled contracts
    -- keep their idempotent answer so old receipts do not change.
    CREATE OR REPLACE FUNCTION vidyanidhi.post_term_deposit_settlement(
      sid bigint,aid bigint,cid bigint,verified_profit numeric,doc text)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $post$
    DECLARE
      previous vidyanidhi.term_deposit_settlements%ROWTYPE;
    BEGIN
      SELECT * INTO previous FROM vidyanidhi.term_deposit_settlements
        WHERE society_id=sid AND contract_id=cid;
      IF FOUND AND previous.profit=verified_profit AND previous.reference=btrim(doc) THEN
        RETURN previous.journal_id;
      END IF;
      RAISE EXCEPTION 'Settlement needs a proposal and a second approval' USING ERRCODE='P0013';
    END;
    $post$;

    REVOKE ALL ON FUNCTION vidyanidhi.term_deposit_settlement_terms(bigint,bigint) FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.propose_term_deposit_settlement(bigint,bigint,bigint,numeric,text) FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.approve_term_deposit_settlement(bigint,bigint,bigint) FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.reject_term_deposit_settlement(bigint,bigint,bigint,text) FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.post_term_deposit_settlement(bigint,bigint,bigint,numeric,text) FROM PUBLIC;

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (64);
END;
$migration$;
COMMIT;
