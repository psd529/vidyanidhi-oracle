import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const database = process.env.VIDYANIDHI_TEST_DB;
const migrations = new URL('../db/migrations/', import.meta.url);

test('fresh migrations, receipt accounting, and sessions across app restarts', {skip:!database}, async () => {
  assert.match(database, /^vidyanidhi_test_[a-z0-9_]+$/, 'Use a disposable test database');
  const sql = input => execFileSync('psql',['-X','-w','-Atq','-v','ON_ERROR_STOP=1','-d',database],
    { input, encoding:'utf8', timeout:30000 }).trim();
  assert.equal(sql("SELECT to_regnamespace('vidyanidhi') IS NULL;"), 't', 'Test database must be empty');
  const files = readdirSync(migrations).filter(file => /^\d{3}_.+\.sql$/.test(file)).sort();
  for (const file of files) sql(readFileSync(new URL(file,migrations),'utf8'));
  assert.equal(Number(sql('SELECT count(*) FROM vidyanidhi.schema_migrations;')), files.length);
  sql(readFileSync(new URL('./collection-fixture.sql',import.meta.url),'utf8'));

  const password='test-account-only-password';
  const salt=randomBytes(16);
  const digest=scryptSync(password,salt,64,{N:32768,r:8,p:3,maxmem:64*1024*1024});
  const passwordHash='scrypt$32768$8$3$'+salt.toString('hex')+'$'+digest.toString('hex');
  sql("INSERT INTO vidyanidhi.societies(name) VALUES ('Session test'); INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required) SELECT id,'session@example.test','"+passwordHash+"','admin',true,false FROM vidyanidhi.societies;");
  if (process.env.VIDYANIDHI_BENCHMARK) sql(readFileSync(new URL('./report-fixture.sql',import.meta.url),'utf8'));
  async function start() {
    const app=spawn(process.execPath,['--input-type=module','-e',
      'import {server} from "./server.mjs"; server.listen(0,"127.0.0.1",()=>console.log(server.address().port));'],
    {cwd:new URL('../',import.meta.url),env:{...process.env,VIDYANIDHI_DB_NAME:database},stdio:['ignore','pipe','inherit']});
    const port=await Promise.race([once(app.stdout,'data').then(([data])=>Number(data)),once(app,'exit').then(()=>{throw Error('Test app exited before listening');})]);
    return {app,origin:'http://127.0.0.1:'+port};
  }
  async function stop(app) {
    const done=once(app,'exit');
    app.kill();
    await done;
  }
  let running=await start();
  try {
    const signIn=await fetch(running.origin+'/login?next=%2Fmembers%3Fpage%3D2',{
      method:'POST',redirect:'manual',headers:{origin:running.origin,'content-type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({email:'session@example.test',password}),
    });
    assert.equal(signIn.status,303);
    assert.equal(signIn.headers.get('location'),'/members?page=2');
    const cookie=signIn.headers.get('set-cookie').split(';',1)[0];
    const token=cookie.split('=',2)[1];
    assert.match(token,/^[a-f0-9]{64}$/);
    assert.equal(sql('SELECT token_hash FROM vidyanidhi.staff_sessions;'),createHash('sha256').update(token).digest('hex'));
    await stop(running.app);
    running=await start();
    const account=sql('SELECT id FROM vidyanidhi.staff_accounts;');
    const headers={cookie,origin:running.origin,'x-office-account':account};
    const continued=await fetch(running.origin+'/office/session?continue=1',{method:'POST',headers});
    assert.equal(continued.status,200);
    assert.ok((await continued.json()).remaining>1700000);
    assert.match(continued.headers.get('set-cookie'),/Max-Age=1800/);
    if (process.env.VIDYANIDHI_BENCHMARK) {
      for (const path of ['/reports/annual','/reports/cashbook']) {
        const start=performance.now();
        const report=await fetch(running.origin+path,{headers,redirect:'manual'});
        await report.arrayBuffer();
        const milliseconds=Math.round(performance.now()-start);
        console.log(path+' with 5,840 entries: '+milliseconds+'ms');
        assert.equal(report.status,200);
        assert.ok(milliseconds<3000,path+' exceeded the benchmark target');
      }
    }
    sql("INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required) SELECT id,'unnamed@example.test','fixture','credit_officer',true,false FROM vidyanidhi.societies;");
    sql("INSERT INTO vidyanidhi.members(society_id,member_number,full_name) SELECT id,'SETUP-1','Setup test member' FROM vidyanidhi.societies;");
    const dashboard=await fetch(running.origin+'/office/admin-dashboard',{headers,redirect:'manual'});
    assert.equal(dashboard.status,200);
    const dashboardHtml=await dashboard.text();
    assert.match(dashboardHtml,/অফিস সেটআপ/);
    assert.match(dashboardHtml,/১ জন অফিসারের নাম বাকি/);
    assert.match(dashboardHtml,/১ জন সদস্য বরাদ্দের অপেক্ষায়/);
    assert.match(dashboardHtml,/১ জন সদস্যের তথ্য বাকি/);
    assert.match(dashboardHtml,/প্রারম্ভিক স্থিতি যাচাই ও পোস্ট করুন/);
    if (!process.env.VIDYANIDHI_BENCHMARK) {
      const cashbook=await fetch(running.origin+'/reports/cashbook',{headers,redirect:'manual'});
      assert.equal(cashbook.status,200);
      assert.match(await cashbook.text(),/দিন বন্ধ করার আগে প্রারম্ভিক হিসাব যাচাই করুন/);
    }
    // Officer creation, password reset and disable/enable through the panel.
    const panelPath='/office/admin/officers-permissions';
    const postForm=(path,fields,extraHeaders=headers)=>fetch(running.origin+path,{method:'POST',redirect:'manual',
      headers:{...extraHeaders,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields)});
    const temporaryFrom=html=>/id="temporary-password" value="([^"]+)"/.exec(html)?.[1];
    const officerLogin=async passwordValue=>{
      const attempt=await postForm('/login',{email:'officer@example.test',password:passwordValue},{origin:running.origin});
      await attempt.arrayBuffer();
      return attempt;
    };
    const created=await postForm(panelPath,{display_name:'পরীক্ষার অফিসার',email:'officer@example.test',role:'credit_officer'});
    assert.equal(created.status,303);
    assert.match(created.headers.get('location'),/temporary=\d+/);
    const createdPage=await fetch(running.origin+created.headers.get('location'),{headers});
    const firstTemporary=temporaryFrom(await createdPage.text());
    assert.ok(firstTemporary,'creation shows the temporary password after redirect');
    const refreshed=await fetch(running.origin+created.headers.get('location'),{headers});
    assert.equal(temporaryFrom(await refreshed.text()),firstTemporary,'refresh keeps the temporary password');
    assert.equal((await officerLogin(firstTemporary)).headers.get('location'),'/password/change');
    const officerId=sql("SELECT id FROM vidyanidhi.staff_accounts WHERE username='officer@example.test';");
    const failedPost=await postForm(panelPath,{permission_scope:'staff',target:officerId,permission_kind:'bogus',allowed:'1'});
    assert.equal(failedPost.status,400);
    const failedHtml=await failedPost.text();
    assert.match(failedHtml,/officer@example\.test/);
    assert.doesNotMatch(failedHtml,/এখনও কর্মকর্তা যুক্ত হয়নি/);
    const selfDisable=await postForm(panelPath,{account_action:'disable',account_target:account,confirm:'yes'});
    assert.equal(selfDisable.status,400);
    await selfDisable.arrayBuffer();
    const reset=await postForm(panelPath,{account_action:'reset_password',account_target:officerId,confirm:'yes'});
    assert.equal(reset.status,303);
    const resetPage=await fetch(running.origin+reset.headers.get('location'),{headers});
    const secondTemporary=temporaryFrom(await resetPage.text());
    assert.ok(secondTemporary && secondTemporary!==firstTemporary,'reset issues a new temporary password');
    assert.equal((await officerLogin(firstTemporary)).status,401,'old password stops working after reset');
    assert.equal((await officerLogin(secondTemporary)).headers.get('location'),'/password/change');
    const disabled=await postForm(panelPath,{account_action:'disable',account_target:officerId,confirm:'yes'});
    assert.equal(disabled.status,303);
    await disabled.arrayBuffer();
    assert.equal((await officerLogin(secondTemporary)).status,401,'disabled officer cannot sign in');
    const resetDisabled=await postForm(panelPath,{account_action:'reset_password',account_target:officerId,confirm:'yes'});
    assert.equal(resetDisabled.status,409);
    await resetDisabled.arrayBuffer();
    const enabled=await postForm(panelPath,{account_action:'enable',account_target:officerId,confirm:'yes'});
    assert.equal(enabled.status,303);
    await enabled.arrayBuffer();
    assert.equal((await officerLogin(secondTemporary)).headers.get('location'),'/password/change');
    const auditEvents=sql('SELECT string_agg(event_type,\',\' ORDER BY id) FROM vidyanidhi.audit_events;');
    for (const event of ['officer_created','officer_password_reset','officer_disabled','officer_enabled']) {
      assert.match(auditEvents,new RegExp(event));
    }
    // DPS/FDR settlement: manual profit under a hard cap, maker-checker post.
    const societyId=sql('SELECT id FROM vidyanidhi.societies;');
    const managerId=sql("INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required) VALUES ("+societyId+",'manager@example.test','fixture','manager',true,false) RETURNING id;");
    const settleMember=sql("INSERT INTO vidyanidhi.members(society_id,member_number,full_name) VALUES ("+societyId+",'SET-1','Settlement member') RETURNING id;");
    const policyId=sql("INSERT INTO vidyanidhi.term_deposit_policies(society_id,recorded_by,kind,annual_rate,term_months,early_mode,early_note) VALUES ("+societyId+","+account+",'fdr',10,12,'manual','manual profit within cap') RETURNING id;");
    sql("INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind) VALUES ("+societyId+",'cash_on_hand','cash','asset'),("+societyId+",'fdr_payable','fdr','liability'),("+societyId+",'term_deposit_profit_expense','profit','expense') ON CONFLICT (society_id,code) DO NOTHING;");
    const makeContract=(reference)=>{
      const contract=sql("INSERT INTO vidyanidhi.term_deposit_contracts(society_id,member_id,kind,reference,opened_on,matures_on,contract_amount,recorded_by,policy_id) VALUES ("+societyId+","+settleMember+",'fdr','"+reference+"',(clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date-400,(clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date-35,100000,"+account+","+policyId+") RETURNING id;");
      const journal=sql("INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by) VALUES ("+societyId+",(clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date-365,'fdr deposit',"+account+") RETURNING id;");
      sql("INSERT INTO vidyanidhi.journal_lines VALUES ("+societyId+","+journal+",1,'cash_on_hand','debit',100000),("+societyId+","+journal+",2,'fdr_payable','credit',100000);");
      sql("UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE society_id="+societyId+" AND id="+journal+";");
      sql("INSERT INTO vidyanidhi.fdr_deposit_postings VALUES ("+societyId+","+contract+","+journal+");");
      return contract;
    };
    const sqlFails=(input,pattern)=>{
      assert.throws(()=>sql(input),pattern);
    };
    const contract1=makeContract('FDR-SET-1');
    // Cap is 100000 * 10% * 365/365 = 10000; above-cap profit is refused.
    sqlFails("SELECT vidyanidhi.propose_term_deposit_settlement("+societyId+","+account+","+contract1+",500000,'DOC-X');",/Profit exceeds the policy cap/);
    sqlFails("SELECT vidyanidhi.propose_term_deposit_settlement("+societyId+","+account+","+contract1+",10000.01,'DOC-X');",/Profit exceeds the policy cap/);
    // The old one-step posting path cannot bypass cap or second approval.
    sqlFails("SELECT vidyanidhi.post_term_deposit_settlement("+societyId+","+account+","+contract1+",9000,'DOC-1');",/second approval/);
    const proposal1=sql("SELECT vidyanidhi.propose_term_deposit_settlement("+societyId+","+account+","+contract1+",9000,'DOC-1');");
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.term_deposit_settlements WHERE contract_id="+contract1+";"),'0','proposal alone posts nothing');
    sqlFails("SELECT vidyanidhi.approve_term_deposit_settlement("+societyId+","+account+","+proposal1+");",/cannot approve their own/);
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.term_deposit_settlements WHERE contract_id="+contract1+";"),'0','self-approval posts nothing');
    const settleJournal=sql("SELECT vidyanidhi.approve_term_deposit_settlement("+societyId+","+managerId+","+proposal1+");");
    assert.ok(Number(settleJournal)>0);
    assert.equal(sql("SELECT profit::text FROM vidyanidhi.term_deposit_settlements WHERE contract_id="+contract1+";"),'9000.00');
    assert.equal(sql("SELECT status FROM vidyanidhi.term_deposit_settlement_proposals WHERE id="+proposal1+";"),'approved');
    const contract2=makeContract('FDR-SET-2');
    const proposal2=sql("SELECT vidyanidhi.propose_term_deposit_settlement("+societyId+","+managerId+","+contract2+",10000,'DOC-2');");
    sql("SELECT vidyanidhi.reject_term_deposit_settlement("+societyId+","+account+","+proposal2+",'নথি মেলেনি');");
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.term_deposit_settlements WHERE contract_id="+contract2+";"),'0','rejection posts nothing');
    assert.equal(sql("SELECT status FROM vidyanidhi.term_deposit_settlement_proposals WHERE id="+proposal2+";"),'rejected');
    const settlementAudit=sql("SELECT string_agg(event_type,',' ORDER BY id) FROM vidyanidhi.audit_events WHERE event_type LIKE 'settlement_%';");
    assert.equal(settlementAudit,'settlement_proposed,settlement_approved,settlement_proposed,settlement_rejected');
    // D1 arrears allocation (migration 065): every full due installment is
    // cut, remainder to savings, a partial installment is never cut.
    const d1Officer=sql("INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required) VALUES ("+societyId+",'d1-officer@example.test','fixture','credit_officer',true,false) RETURNING id;");
    sql("INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind) VALUES ("+societyId+",'loan_principal_receivable','principal','asset') ON CONFLICT (society_id,code) DO NOTHING;");
    const makeArrearsLoan=(label,installments)=>{
      const member=sql("INSERT INTO vidyanidhi.members(society_id,member_number,full_name) VALUES ("+societyId+",'"+label+"','D1 member') RETURNING id;");
      sql("INSERT INTO vidyanidhi.member_assignments(society_id,member_id,officer_id) VALUES ("+societyId+","+member+","+d1Officer+");");
      const principal=installments.reduce((sum,row)=>sum+row[0],0);
      const profit=installments.reduce((sum,row)=>sum+row[1],0);
      const application=sql("INSERT INTO vidyanidhi.loan_applications(society_id,member_id,submitted_by,request_id,requested_bdt,purpose,decision,decided_by,decided_at,submitted_at) VALUES ("+societyId+","+member+","+d1Officer+",gen_random_uuid(),"+principal+",'D1 loan','approved',"+managerId+",now(),now()-interval '30 days') RETURNING id;");
      const journal=sql("INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by) VALUES ("+societyId+",(clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date-30,'D1 loan opening',"+managerId+") RETURNING id;");
      sql("INSERT INTO vidyanidhi.disbursed_loans(society_id,application_id,member_id,journal_id,disbursed_on,principal_bdt,profit_bdt,emergency_fund_bdt) VALUES ("+societyId+","+application+","+member+","+journal+",(clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date-30,"+principal+","+profit+",0);");
      installments.forEach((row,index)=>{
        sql("INSERT INTO vidyanidhi.loan_installments(society_id,application_id,installment_no,due_on,principal_bdt,profit_bdt) VALUES ("+societyId+","+application+","+(index+1)+",(clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date+"+row[2]+","+row[0]+","+row[1]+");");
      });
      return member;
    };
    const collectAndSplit=(member,amount)=>{
      const receipt=sql("SELECT vidyanidhi.record_member_collection("+societyId+","+d1Officer+","+member+",gen_random_uuid(),"+amount+",'regular','desktop',"+d1Officer+");");
      const loan=sql("SELECT coalesce(sum(amount_bdt),0)::text FROM vidyanidhi.loan_receipt_postings WHERE collection_id="+receipt+";");
      const savings=sql("SELECT coalesce(sum(l.amount_bdt),0)::text FROM vidyanidhi.journal_lines l JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(l.society_id,l.journal_id) WHERE j.collection_id="+receipt+" AND l.account_code='member_savings_payable' AND l.side='credit';");
      return [Number(loan),Number(savings)];
    };
    // Two installments of 700 overdue, two still in the future.
    const arrearsSchedule=[[625,75,-14],[625,75,-7],[625,75,7],[625,75,14]];
    assert.deepEqual(collectAndSplit(makeArrearsLoan('D1-2100',arrearsSchedule),2100),[1400,700],
      '2100 clears both overdue installments, remainder to savings, future not prepaid');
    assert.deepEqual(collectAndSplit(makeArrearsLoan('D1-1000',arrearsSchedule),1000),[700,300],
      '1000 clears one overdue installment, remainder below the next is savings');
    assert.deepEqual(collectAndSplit(makeArrearsLoan('D1-300',arrearsSchedule),300),[0,300],
      'D2: below one installment everything is savings');
    // Pankaj's example: installment 1000; 990 is all savings, then 1010
    // cuts the full installment and leaves 10 to savings.
    const thousandMember=makeArrearsLoan('D1-1010',[[900,100,-7],[900,100,0]]);
    assert.deepEqual(collectAndSplit(thousandMember,990),[0,990]);
    assert.deepEqual(collectAndSplit(thousandMember,1010),[1000,10]);
    const loggedOut=await fetch(running.origin+'/logout',{method:'POST',redirect:'manual',headers});
    assert.equal(loggedOut.status,303);
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.staff_sessions;'),'0');
    const expired=await fetch(running.origin+'/office/session?continue=1',{method:'POST',headers});
    assert.equal(expired.status,401);
  } finally { if (running.app.exitCode===null && running.app.signalCode===null) await stop(running.app); }
});
