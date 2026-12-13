BEGIN;

INSERT INTO vidyanidhi.societies(name) VALUES ('Test society');
INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required)
VALUES (1,'officer@example.test','fixture','credit_officer',true,false),
       (1,'other@example.test','fixture','credit_officer',true,false),
       (1,'manager@example.test','fixture','manager',true,false);
INSERT INTO vidyanidhi.members(society_id,member_number,full_name) VALUES (1,'TEST-1','Test member');
INSERT INTO vidyanidhi.member_assignments(society_id,member_id,officer_id) VALUES (1,1,1);
INSERT INTO vidyanidhi.loan_applications(society_id,member_id,submitted_by,request_id,requested_bdt,purpose,decision,decided_by,decided_at,submitted_at)
VALUES (1,1,1,'00000000-0000-4000-8000-000000000001',1000,'Test loan','approved',3,now(),now()-interval '1 day');
INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind)
VALUES (1,'loan_principal_receivable','Principal','asset');
INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
VALUES (1,(now() AT TIME ZONE 'Asia/Dhaka')::date-1,'Fixture loan opening',3);
INSERT INTO vidyanidhi.disbursed_loans(society_id,application_id,member_id,journal_id,disbursed_on,principal_bdt,profit_bdt,emergency_fund_bdt)
VALUES (1,1,1,1,(now() AT TIME ZONE 'Asia/Dhaka')::date-1,1000,120,17.50);
INSERT INTO vidyanidhi.loan_installments(society_id,application_id,installment_no,due_on,principal_bdt,profit_bdt)
SELECT 1,1,n,(now() AT TIME ZONE 'Asia/Dhaka')::date+n,250,30 FROM generate_series(1,4) n;

DO $test$
DECLARE
    case_row record;
    receipt bigint;
    first_receipt bigint;
    day date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
    FOR case_row IN SELECT * FROM (VALUES
      ('00000000-0000-4000-8000-000000000002'::uuid,280,'regular',280,0),
      ('00000000-0000-4000-8000-000000000003'::uuid,100,'regular',0,100),
      ('00000000-0000-4000-8000-000000000004'::uuid,840,'regular',280,560),
      ('00000000-0000-4000-8000-000000000005'::uuid,10,'fund',10,0)
    ) AS expected(request_id,amount,purpose,loan,savings)
    LOOP
      receipt := vidyanidhi.record_member_collection(1,1,1,case_row.request_id,case_row.amount,case_row.purpose,'desktop',1);
      first_receipt := coalesce(first_receipt,receipt);
      ASSERT receipt = vidyanidhi.record_member_collection(1,1,1,case_row.request_id,case_row.amount,case_row.purpose,'desktop',1), 'Receipt retry created a duplicate';
      ASSERT (SELECT coalesce(sum(amount_bdt),0) FROM vidyanidhi.loan_receipt_postings WHERE collection_id=receipt)=case_row.loan, 'Loan allocation mismatch';
      ASSERT (SELECT coalesce(sum(l.amount_bdt),0) FROM vidyanidhi.journal_lines l JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(l.society_id,l.journal_id)
        WHERE j.collection_id=receipt AND l.account_code='member_savings_payable' AND l.side='credit')=case_row.savings, 'Savings allocation mismatch';
    END LOOP;
    BEGIN
      PERFORM vidyanidhi.record_member_collection(1,2,1,'00000000-0000-4000-8000-000000000006',10,'regular','desktop',2);
      RAISE EXCEPTION 'Unassigned officer was allowed to collect';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    ASSERT NOT EXISTS (
      SELECT 1 FROM vidyanidhi.journal_entries j JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id)
      WHERE j.posted_at IS NOT NULL GROUP BY j.id HAVING sum(CASE l.side WHEN 'debit' THEN l.amount_bdt ELSE -l.amount_bdt END)<>0
    ), 'Posted journal is unbalanced';
    FOREACH receipt IN ARRAY ARRAY[1229,1231] LOOP
      BEGIN
        PERFORM vidyanidhi.close_cash_day(1,3,day,receipt);
        RAISE EXCEPTION 'Cash mismatch closed without the required policy';
      EXCEPTION WHEN check_violation THEN NULL;
      END;
    END LOOP;
    ASSERT vidyanidhi.close_cash_day(1,3,day,1230)=day, 'Matching cash could not close';
END;
$test$;

ROLLBACK;
