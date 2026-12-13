BEGIN;

INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind)
SELECT id,'cash_on_hand','Cash','asset' FROM vidyanidhi.societies
UNION ALL SELECT id,'sample_income','Sample income','revenue' FROM vidyanidhi.societies;

INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
SELECT a.society_id,(now() AT TIME ZONE 'Asia/Dhaka')::date+n,'Benchmark entry',a.id
FROM vidyanidhi.staff_accounts a CROSS JOIN generate_series(-729,0) n CROSS JOIN generate_series(1,8);

INSERT INTO vidyanidhi.journal_lines(society_id,journal_id,line_number,account_code,side,amount_bdt)
SELECT j.society_id,j.id,v.line,v.account,v.side,100
FROM vidyanidhi.journal_entries j CROSS JOIN (VALUES
  (1,'cash_on_hand','debit'),(2,'sample_income','credit')
) v(line,account,side);
UPDATE vidyanidhi.journal_entries SET posted_at=now();
COMMIT;

ANALYZE vidyanidhi.journal_entries;
ANALYZE vidyanidhi.journal_lines;
