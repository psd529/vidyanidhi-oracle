BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM vidyanidhi.schema_migrations WHERE version=77) THEN RETURN; END IF;
  CREATE TABLE vidyanidhi.payable_heads(
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,society_id bigint NOT NULL,
    label text NOT NULL CHECK(length(trim(label)) BETWEEN 1 AND 80),
    kind text NOT NULL CHECK(kind IN ('fixed','variable','dps_manual')),
    amount numeric CHECK(amount>0 AND amount<1e12 AND round(amount,2)=amount),
    due_day int NOT NULL CHECK(due_day BETWEEN 1 AND 31),
    active boolean NOT NULL DEFAULT true,created_by bigint NOT NULL,
    start_month date NOT NULL CHECK(extract(day from start_month)=1),
    CHECK((kind='fixed')=(amount IS NOT NULL)),
    FOREIGN KEY(society_id,created_by) REFERENCES vidyanidhi.staff_accounts(society_id,id),
    UNIQUE(society_id,label),UNIQUE(society_id,id));
  CREATE TABLE vidyanidhi.payable_lines(
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,society_id bigint NOT NULL,head_id bigint NOT NULL,
    period date NOT NULL CHECK(extract(day from period)=1),
    status text NOT NULL DEFAULT 'pending' CHECK(status IN('pending','posted','reversed')),
    amount numeric CHECK(amount>0 AND amount=round(amount,2) AND amount<1e12),
    posted_by bigint,journal_id bigint,reversed_journal_id bigint,request_id uuid,reverse_id uuid,
    UNIQUE(society_id,request_id),UNIQUE(society_id,reverse_id),
    FOREIGN KEY(society_id,head_id) REFERENCES vidyanidhi.payable_heads(society_id,id),
    FOREIGN KEY(society_id,journal_id) REFERENCES vidyanidhi.journal_entries(society_id,id),
    FOREIGN KEY(society_id,reversed_journal_id) REFERENCES vidyanidhi.journal_entries(society_id,id));
  CREATE UNIQUE INDEX payable_month_once ON vidyanidhi.payable_lines(society_id,head_id,period) WHERE status<>'reversed';
  CREATE FUNCTION vidyanidhi.protect_payable() RETURNS trigger LANGUAGE plpgsql AS $protect$
  BEGIN
    IF TG_OP='DELETE' OR OLD.status='reversed' OR (OLD.status='posted' AND
      (NEW.status<>'reversed' OR NEW.reversed_journal_id IS NULL OR NEW.reverse_id IS NULL OR
       (to_jsonb(NEW)-'status'-'reversed_journal_id'-'reverse_id') IS DISTINCT FROM (to_jsonb(OLD)-'status'-'reversed_journal_id'-'reverse_id'))) THEN
      RAISE EXCEPTION 'Immutable payable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END; $protect$;
  CREATE TRIGGER payable_immutable BEFORE UPDATE OR DELETE ON vidyanidhi.payable_lines FOR EACH ROW EXECUTE FUNCTION vidyanidhi.protect_payable();
  CREATE FUNCTION vidyanidhi.generate_payable_lines(org bigint,period_start date) RETURNS void LANGUAGE sql SET search_path=pg_catalog,vidyanidhi AS $generate$
    INSERT INTO vidyanidhi.payable_lines(society_id,head_id,period)
      SELECT org,id,period_start FROM vidyanidhi.payable_heads WHERE society_id=org AND active AND start_month<=period_start ON CONFLICT DO NOTHING;
  $generate$;
  CREATE FUNCTION vidyanidhi.control_journal(org bigint,actor bigint,memo_text text,dr text,cr text,amount numeric)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $journal$
  DECLARE today date:=(now() AT TIME ZONE 'Asia/Dhaka')::date; j bigint;
  BEGIN
    PERFORM vidyanidhi.lock_cash_day(org);
    IF amount IS NULL OR amount<=0 OR amount<>round(amount,2) OR amount>=1e12 OR dr=cr OR EXISTS(SELECT FROM vidyanidhi.cash_closings WHERE society_id=org AND business_day>=today) THEN
      RAISE EXCEPTION 'Invalid amount or closed day' USING ERRCODE='23514'; END IF;
    INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind) VALUES
      (org,'cash_on_hand','হাতে নগদ','asset'),(org,'dps_profit_due','ডিপিএস মুনাফা দায়','liability'),
      (org,'admission_fee_income','ভর্তি ফি','revenue') ON CONFLICT DO NOTHING;
    IF cr='cash_on_hand' AND amount>(SELECT coalesce(sum(CASE WHEN l.side='debit' THEN l.amount_bdt ELSE -l.amount_bdt END),0)
      FROM vidyanidhi.journal_lines l JOIN vidyanidhi.journal_entries e ON e.id=l.journal_id AND e.society_id=l.society_id
      WHERE l.society_id=org AND l.account_code=cr AND e.posted_at IS NOT NULL AND e.entry_day<=today)
      THEN RAISE EXCEPTION 'Insufficient cash' USING ERRCODE='P0001'; END IF;
    INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by) VALUES(org,today,memo_text,actor) RETURNING id INTO j;
    INSERT INTO vidyanidhi.journal_lines VALUES(org,j,1,dr,'debit',amount),(org,j,2,cr,'credit',amount);
    UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE society_id=org AND id=j;
    RETURN j;
  END; $journal$;
  CREATE FUNCTION vidyanidhi.process_payable(org bigint,actor bigint,line bigint,req uuid,amt numeric,undo boolean)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $post$
  DECLARE l vidyanidhi.payable_lines%ROWTYPE; h vidyanidhi.payable_heads%ROWTYPE; j bigint; expense text; counterpart text;
  BEGIN
    IF NOT vidyanidhi.has_permission(org,actor,'payable.post') THEN RAISE insufficient_privilege; END IF;
    PERFORM vidyanidhi.lock_cash_day(org);
    SELECT * INTO l FROM vidyanidhi.payable_lines WHERE society_id=org AND id=line FOR UPDATE;
    IF NOT FOUND OR req IS NULL THEN RAISE invalid_parameter_value; END IF;
    IF undo AND req=l.reverse_id THEN RETURN l.reversed_journal_id; END IF;
    IF NOT undo AND req=l.request_id AND actor=l.posted_by AND amt=l.amount THEN RETURN l.journal_id; END IF;
    SELECT * INTO h FROM vidyanidhi.payable_heads WHERE society_id=org AND id=l.head_id FOR SHARE;
    expense:='monthly_expense_'||h.id;
    counterpart:=CASE WHEN h.kind='dps_manual' THEN 'dps_profit_due' ELSE 'cash_on_hand' END;
    IF undo THEN
      IF l.status<>'posted' OR actor=l.posted_by THEN RAISE insufficient_privilege; END IF;
      j:=vidyanidhi.control_journal(org,actor,'উল্টো এন্ট্রি · '||h.label||' · '||l.period,counterpart,expense,l.amount);
      UPDATE vidyanidhi.payable_lines SET status='reversed',reversed_journal_id=j,reverse_id=req WHERE id=line;
      PERFORM vidyanidhi.generate_payable_lines(org,l.period);
    ELSE
      IF l.status<>'pending' OR NOT h.active OR (h.kind='fixed' AND h.amount IS DISTINCT FROM amt) OR l.period>(now() AT TIME ZONE 'Asia/Dhaka')::date THEN RAISE invalid_parameter_value; END IF;
      INSERT INTO vidyanidhi.ledger_accounts VALUES(org,expense,h.label,'expense') ON CONFLICT DO NOTHING;
      j:=vidyanidhi.control_journal(org,actor,h.label||' · '||l.period,expense,counterpart,amt);
      UPDATE vidyanidhi.payable_lines SET status='posted',posted_by=actor,journal_id=j,request_id=req,amount=amt WHERE id=line;
    END IF;
    RETURN j;
  END; $post$;
  REVOKE ALL ON FUNCTION vidyanidhi.control_journal(bigint,bigint,text,text,text,numeric),vidyanidhi.process_payable(bigint,bigint,bigint,uuid,numeric,boolean),vidyanidhi.generate_payable_lines(bigint,date) FROM PUBLIC;
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (77);
END;
$migration$;
COMMIT;

