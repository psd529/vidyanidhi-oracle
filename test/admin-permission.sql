INSERT INTO vidyanidhi.societies(name) VALUES ('Tests');
INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required)
VALUES (1,'admin@example.test','fixture','admin',true,false),(1,'manager@example.test','fixture','manager',true,false);
DO $test$
BEGIN
 ASSERT vidyanidhi.has_permission(1,2,'collection.entry');
 ASSERT NOT vidyanidhi.has_permission(1,2,'expense.entry');
 BEGIN
 PERFORM vidyanidhi.set_staff_permission(1,2,2,'expense.entry',true);
 RAISE EXCEPTION 'Manager allowed';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM vidyanidhi.set_staff_permission(1,1,2,'expense.entry',true);
 ASSERT vidyanidhi.has_permission(1,2,'expense.entry');
 PERFORM vidyanidhi.set_staff_permission(1,1,2,'expense.entry',false);
 ASSERT NOT vidyanidhi.has_permission(1,2,'expense.entry');
 ASSERT (SELECT count(*) FROM vidyanidhi.audit_events WHERE event_type='permission_changed')=2;
END;
$test$;
UPDATE vidyanidhi.staff_accounts SET pin_hash='test-only' WHERE id=1;
INSERT INTO vidyanidhi.staff_sessions(token_hash,society_id,staff_id,expires_at,temporary) VALUES(repeat('a',64),1,1,now()+interval '1 hour',false);
DO $form$
DECLARE v int;
BEGIN
 SELECT permission_version INTO v FROM vidyanidhi.staff_accounts WHERE id=2;
 ASSERT vidyanidhi.apply_permission_form(1,1,2,'manager',v,repeat('a',64),'test-only','["expense.entry"]',true,true,false);
 ASSERT NOT vidyanidhi.apply_permission_form(1,1,2,'manager',v,repeat('a',64),'test-only','[]',true,true,false);
 ASSERT vidyanidhi.has_permission(1,2,'expense.entry');
 ASSERT NOT vidyanidhi.has_permission(1,2,'loan.apply');
END;
$form$;
DO $money$
DECLARE period date:=date_trunc('month',now() AT TIME ZONE 'Asia/Dhaka')::date;
  mid bigint; lid bigint; journal bigint; req uuid:=gen_random_uuid();
  day date:=(now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
  PERFORM vidyanidhi.set_staff_permission(1,1,2,'payable.post',true);
  INSERT INTO vidyanidhi.payable_heads(society_id,label,kind,due_day,created_by,start_month) VALUES(1,'Test DPS manual','dps_manual',1,1,period);
  PERFORM vidyanidhi.generate_payable_lines(1,period);
  PERFORM vidyanidhi.generate_payable_lines(1,period);
  SELECT id INTO STRICT lid FROM vidyanidhi.payable_lines;
  journal:=vidyanidhi.process_payable(1,2,lid,req,125,false);
  ASSERT vidyanidhi.process_payable(1,2,lid,req,125,false)=journal;
  ASSERT (SELECT count(*) FROM vidyanidhi.journal_lines l WHERE l.journal_id=journal AND l.account_code='cash_on_hand')=0;
  BEGIN
    UPDATE vidyanidhi.payable_lines SET amount=126 WHERE id=lid;
    RAISE EXCEPTION 'Edited posted payable';
  EXCEPTION WHEN check_violation THEN NULL; END;
  PERFORM vidyanidhi.process_payable(1,1,lid,gen_random_uuid(),NULL,true);
  ASSERT (SELECT count(*) FROM vidyanidhi.payable_lines WHERE status='pending')=1;
  ASSERT vidyanidhi.closed_day(1,'2027-01-01');
  BEGIN
    INSERT INTO vidyanidhi.calendar_days(society_id,day,closed,changed_by) VALUES(1,'2027-01-01',false,1);
    RAISE EXCEPTION 'Friday opened';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO vidyanidhi.members(society_id,member_number,full_name,registered_by) VALUES(1,'FEE1','Fee example',1) RETURNING id INTO mid;
  ASSERT (SELECT admission_fee_due_bdt FROM vidyanidhi.members WHERE id=mid)=50;
  BEGIN
    UPDATE vidyanidhi.members SET member_number='FEE2' WHERE id=mid;
    RAISE EXCEPTION 'Renumbered member';
  EXCEPTION WHEN check_violation THEN NULL; END;
  IF NOT vidyanidhi.closed_day(1,day) THEN
    req:=gen_random_uuid();
    journal:=vidyanidhi.post_admission_fee(1,1,mid,req);
    ASSERT vidyanidhi.post_admission_fee(1,1,mid,req)=journal;
    ASSERT (SELECT admission_fee_journal_id FROM vidyanidhi.members WHERE id=mid)=journal;
    ASSERT (SELECT count(*) FROM vidyanidhi.journal_lines l WHERE l.journal_id=journal)=2;
  END IF;
END;
$money$;
