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
  // Synchronous SQL fixtures can outlast the HTTP server's keep-alive window.
  const fetch=(url,options={})=>globalThis.fetch(url,{...options,headers:{...options.headers,connection:'close'}});
  const sql = input => execFileSync('psql',['-X','-w','-Atq','-v','ON_ERROR_STOP=1','-d',database],
    { input, encoding:'utf8', timeout:30000 }).trim();
  assert.equal(sql("SELECT to_regnamespace('vidyanidhi') IS NULL;"), 't', 'Test database must be empty');
  const files = readdirSync(migrations).filter(file => /^\d{3}_.+\.sql$/.test(file)).sort();
  for (const file of files) sql(readFileSync(new URL(file,migrations),'utf8'));
  assert.equal(Number(sql('SELECT count(*) FROM vidyanidhi.schema_migrations;')), files.length);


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
    const originalExpiry=sql('SELECT expires_at FROM vidyanidhi.staff_sessions;');
    const continued=await fetch(running.origin+'/office/session?continue=1',{method:'POST',headers});
    assert.equal(continued.status,200);
    assert.ok((await continued.json()).remaining>28700000);
    assert.equal(continued.headers.get('set-cookie'),null);
    assert.equal(sql('SELECT expires_at FROM vidyanidhi.staff_sessions;'),originalExpiry);
    // B2: four correct logins at once must all succeed (the concurrency
    // gate counts failures, never valid officers), each with its own
    // cookie/session.
    const concurrent = await Promise.all([1,2,3,4].map(() => fetch(running.origin+'/login',{
      method:'POST',redirect:'manual',headers:{origin:running.origin,'content-type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({email:'session@example.test',password}),
    })));
    assert.deepEqual(concurrent.map(r=>r.status),[303,303,303,303]);
    const concurrentCookies = concurrent.map(r=>r.headers.get('set-cookie').split(';',1)[0]);
    assert.equal(new Set(concurrentCookies).size,4,'each concurrent login gets its own session cookie');
    assert.equal(sql('SELECT count(DISTINCT token_hash) FROM vidyanidhi.staff_sessions;'),'5');
    for (const concurrentCookie of concurrentCookies) {
      const out = await fetch(running.origin+'/logout',{method:'POST',redirect:'manual',
        headers:{cookie:concurrentCookie,origin:running.origin,'x-office-account':account}});
      assert.equal(out.status,303);
      await out.arrayBuffer();
    }
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.staff_sessions;'),'1');
    const annualPath='/reports/annual?year=2020';
    const annualReport=await fetch(running.origin+annualPath,{headers,redirect:'manual'});
    const printedAudit=await fetch(running.origin+annualPath+'&view=print',{headers,redirect:'manual'});
    assert.equal(annualReport.status,200);
    assert.equal(printedAudit.status,200);
    const annualHtml=await annualReport.text();
    const annualPrintHtml=await printedAudit.text();
    for (const html of [annualHtml,annualPrintHtml]) {
      assert.match(html,/অর্থবছর ২০১৯–২০২০/);
      assert.match(html,/আয় ও ব্যয়/);
      assert.match(html,/আর্থিক অবস্থান/);
      assert.match(html,/খাতভিত্তিক ট্রায়াল ব্যালেন্স/);
      assert.match(html,/এই সময় পর্যন্ত খাতায় পোস্ট করা হিসাব নেই/);
      assert.match(html,/৳০\.০০/);
    }
    assert.equal((annualHtml.match(/class="annual-print-link"/g)||[]).length,1);
    assert.match(annualHtml,/@view-transition\{navigation:none\}/);
    assert.doesNotMatch(annualPrintHtml,/class="annual-controls"/);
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
    assert.match(dashboardHtml,/সেটআপ অগ্রগতি/);
    assert.match(dashboardHtml,/০ \/ ৬ ধাপ সম্পূর্ণ/);
    assert.match(dashboardHtml,/১ জন অফিসারের নাম বাকি/);
    assert.match(dashboardHtml,/১ জন সদস্য বরাদ্দের অপেক্ষায়/);
    assert.match(dashboardHtml,/১ জন সদস্যের তথ্য বাকি/);
    assert.match(dashboardHtml,/প্রারম্ভিক হিসাব/);
    assert.match(dashboardHtml,/মোট স্থিতি → সদস্য মিল → খসড়া → পোস্ট/);
    const settingsResponse=await fetch(running.origin+'/office/admin-dashboard?view=settings',{headers,redirect:'manual'});
    assert.equal(settingsResponse.status,200);
    const settingsHtml=await settingsResponse.text();
    const settingsContent=settingsHtml.slice(settingsHtml.indexOf('id="office-configuration"'),settingsHtml.indexOf('</main>'));
    assert.equal((settingsContent.match(/<form /g)||[]).length,4);
    assert.match(settingsContent,/PC থেকে QR স্ক্যান করে অথবা ফোনে সরাসরি ক্যামেরা/);
    assert.match(settingsContent,/role="switch" aria-checked="(?:true|false)" aria-label="ছবি ও NID সিঙ্ক"/);
    assert.match(settingsContent,/name="permission_kind" value="shared_pc"/);
    assert.match(settingsContent,/name="permission_kind" value="loan_limit"/);
    assert.match(settingsContent,/name="admission_fee"/);
    const security=settingsContent.split('id="security"')[1].split('</section>')[0];
    assert.match(security,/নিরাপত্তা/);
    assert.equal((settingsContent.match(/<a /g)||[]).length,2);
    for(const kind of ['members','officers']){
      const path='/office/admin/factory-reset?kind='+kind;
      assert.equal(security.split('href="'+path+'"').length,2);
      const target=await fetch(running.origin+path,{headers,redirect:'manual'});
      assert.equal(target.status,200);
      assert.ok((await target.text()).includes('href="/office/admin-dashboard?view=settings#security"'));
    }
    for(const path of ['/members','/office/admin/officers-permissions']){
      const list=await fetch(running.origin+path,{headers,redirect:'manual'});
      assert.equal(list.status,200);
      assert.doesNotMatch(await list.text(),/href="[^"]*factory-reset/);
    }
    const memberId=sql("SELECT id FROM vidyanidhi.members WHERE member_number='SETUP-1';");
    sql('UPDATE vidyanidhi.members SET admission_fee_due_bdt=NULL WHERE id='+memberId); // Legacy member fixture
    const preview=await fetch(running.origin+'/loans/new?id='+memberId+'&amount=10000&disburse=2026-12-18',
      {headers,redirect:'manual'});
    assert.equal(preview.status,200);
    const previewHtml=await preview.text();
    assert.match(previewHtml,/data-preview-loan-schedule/);
    assert.match(previewHtml,/data-loan-schedule-content/);
    assert.match(previewHtml,/৳১১,২০০/);
    assert.match(previewHtml,/name="frequency" value="weekly" disabled/);
    assert.equal((previewHtml.match(/<tr><th scope="row">/g) || []).length,112);
    if (!process.env.VIDYANIDHI_BENCHMARK) {
      const cashbook=await fetch(running.origin+'/reports/cashbook',{headers,redirect:'manual'});
      assert.equal(cashbook.status,200);
      assert.match(await cashbook.text(),/দিন বন্ধ করার আগে প্রারম্ভিক হিসাব যাচাই করুন/);
      const ledger=await fetch(running.origin+'/reports/cashbook?view=ledger',{headers,redirect:'manual'});
      assert.equal(ledger.status,200);
      const ledgerHtml=await ledger.text();
      assert.match(ledgerHtml, /খাতাভিত্তিক স্থিতি/);
      assert.match(ledgerHtml, /name="view" value="ledger"/);
      assert.doesNotMatch(ledgerHtml, /data-closing-paisa|name="counted"/);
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
    assert.match(created.headers.get('location'),/edit=\d+/);
    const createdPage=await fetch(running.origin+created.headers.get('location'),{headers});
    const createdHtml=await createdPage.text();
    assert.match(createdHtml,/permission-batch-form/);
    assert.equal(temporaryFrom(createdHtml),undefined,'password is shown after saving permissions');
    const officerId=sql("SELECT id FROM vidyanidhi.staff_accounts WHERE username='officer@example.test';");
    assert.equal((await postForm('/office/staff-pins',{password,new_pin:'4832'})).status,303);
    const permissionForm={permission_batch:officerId,permission_role:'credit_officer',pin:'4832',version:sql('SELECT permission_version FROM vidyanidhi.staff_accounts WHERE id='+officerId)};
    for(const key of sql('SELECT key FROM vidyanidhi.permission_catalog ORDER BY key').split(/\r?\n/))permissionForm['previous_'+key]='0';
    const permissionColumns={desktop:'allow_desktop_collection',photo:'allow_photo_sync'};
    for(const [key,column] of Object.entries(permissionColumns))permissionForm['previous_'+key]=sql('SELECT '+column+' FROM vidyanidhi.staff_accounts WHERE id='+officerId)==='t'?'1':'0';
    permissionForm.permission_desktop='1';
    permissionForm['permission_collection.mobile']='1';
    permissionForm['permission_collection.entry']='1';
    const savedPermissions=await postForm(panelPath,permissionForm);
    assert.equal(savedPermissions.status,303);
    assert.match(savedPermissions.headers.get('location'),/temporary=\d+/);
    assert.equal(sql('SELECT allow_desktop_collection AND allow_mobile_collection AND NOT allow_photo_sync AND NOT can_edit_members FROM vidyanidhi.staff_accounts WHERE id='+officerId),'t');
    const invalidPermission=await postForm(panelPath,{...permissionForm,permission_assign:'1'});
    assert.equal(invalidPermission.status,400,'a credit officer cannot receive manager-only permission');
    const stalePermission=await postForm(panelPath,permissionForm);
    if(Object.keys(permissionColumns).some(key=>permissionForm['previous_'+key] !== (permissionForm['permission_'+key]?'1':'0'))) {
      assert.equal(stalePermission.status,409,'a stale permission editor must not overwrite a later save');
    }
    const passwordPage=await fetch(running.origin+savedPermissions.headers.get('location'),{headers});
    const firstTemporary=temporaryFrom(await passwordPage.text());
    assert.ok(firstTemporary,'permission save reveals the temporary password');
    const refreshed=await fetch(running.origin+savedPermissions.headers.get('location'),{headers});
    assert.equal(temporaryFrom(await refreshed.text()),firstTemporary,'refresh keeps the temporary password');
    assert.equal((await officerLogin(firstTemporary)).headers.get('location'),'/password/change');
    const failedPost=await postForm(panelPath,{permission_scope:'staff',target:officerId,permission_kind:'bogus',allowed:'1'});
    assert.equal(failedPost.status,403);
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
    const disabled=await postForm(panelPath,{account_action:'disable',account_target:officerId,confirm:'yes',pin:'4832'});
    assert.equal(disabled.status,303);
    await disabled.arrayBuffer();
    assert.equal((await officerLogin(secondTemporary)).status,401,'disabled officer cannot sign in');
    const resetDisabled=await postForm(panelPath,{account_action:'reset_password',account_target:officerId,confirm:'yes'});
    assert.equal(resetDisabled.status,409);
    await resetDisabled.arrayBuffer();
    const enabled=await postForm(panelPath,{account_action:'enable',account_target:officerId,confirm:'yes'});
    assert.equal(enabled.status,303);
    await enabled.arrayBuffer();
    const officerSession=await officerLogin(secondTemporary);
    assert.equal(officerSession.headers.get('location'),'/password/change');
    const officerCookie=officerSession.headers.get('set-cookie').split(';',1)[0];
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
    // The first deposit alone cannot cover principal plus profit.
    sqlFails("SELECT vidyanidhi.approve_term_deposit_settlement("+societyId+","+managerId+","+proposal1+");",/Insufficient cash/);
    assert.equal(sql("SELECT status FROM vidyanidhi.term_deposit_settlement_proposals WHERE id="+proposal1+";"),'pending');
    const contract2=makeContract('FDR-SET-2');
    const settleJournal=sql("SELECT vidyanidhi.approve_term_deposit_settlement("+societyId+","+managerId+","+proposal1+");");
    assert.ok(Number(settleJournal)>0);
    assert.equal(sql("SELECT profit=9000.00 FROM vidyanidhi.term_deposit_settlements WHERE contract_id="+contract1+";"),'t');
    assert.equal(sql("SELECT status FROM vidyanidhi.term_deposit_settlement_proposals WHERE id="+proposal1+";"),'approved');
    const proposal2=sql("SELECT vidyanidhi.propose_term_deposit_settlement("+societyId+","+managerId+","+contract2+",10000,'DOC-2');");
    sql("SELECT vidyanidhi.reject_term_deposit_settlement("+societyId+","+account+","+proposal2+",'নথি মেলেনি');");
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.term_deposit_settlements WHERE contract_id="+contract2+";"),'0','rejection posts nothing');
    assert.equal(sql("SELECT status FROM vidyanidhi.term_deposit_settlement_proposals WHERE id="+proposal2+";"),'rejected');
    const settlementAudit=sql("SELECT string_agg(event_type,',' ORDER BY id) FROM vidyanidhi.audit_events WHERE event_type LIKE 'settlement_%';");
    assert.equal(settlementAudit,'settlement_proposed,settlement_approved,settlement_proposed,settlement_rejected');
    const loggedOut=await fetch(running.origin+'/logout',{method:'POST',redirect:'manual',headers});
    assert.equal(loggedOut.status,303);
    assert.equal(sql('SELECT staff_id FROM vidyanidhi.staff_sessions;'),String(officerId),'admin logout preserves the other officer session');
    const deskOut=id=>fetch(running.origin+'/logout',{method:'POST',redirect:'manual',headers:{
      origin:running.origin,cookie:officerCookie,'X-Office-Logout':'desk','X-Office-Account':String(id)}});
    assert.equal((await deskOut(account)).status,409);
    assert.equal(sql('SELECT staff_id FROM vidyanidhi.staff_sessions;'),String(officerId));
    const officerLogout=await deskOut(officerId);
    assert.equal(officerLogout.status,204);
    assert.match(officerLogout.headers.get('set-cookie'),/Max-Age=0/);
    const signedOut=await fetch(running.origin+'/office',{redirect:'manual',headers:{cookie:officerCookie}});
    assert.match(signedOut.headers.get('location'),/^\/login/);
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.staff_sessions;'),'0');
    const expired=await fetch(running.origin+'/office/session?continue=1',{method:'POST',headers});
    assert.equal(expired.status,401);
    // Handover keeps the old session until the destination authenticates.
    sql("INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required) "+
      "SELECT s.id,v.email,'"+passwordHash+"',v.role,true,false FROM vidyanidhi.societies s CROSS JOIN "+
      "(VALUES ('switch-manager@example.test','manager'),('switch-co@example.test','credit_officer')) v(email,role);");
    const adminLogin = await fetch(running.origin+'/login',{method:'POST',redirect:'manual',
      headers:{origin:running.origin,'content-type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({email:'session@example.test',password})});
    assert.equal(adminLogin.status,303,'admin can still sign in normally');
    const adminHeaders={cookie:adminLogin.headers.get('set-cookie').split(';',1)[0],origin:running.origin,
      'content-type':'application/x-www-form-urlencoded','x-office-account':account};
    const registration=await fetch(running.origin+'/members',{method:'POST',redirect:'manual',
      headers:adminHeaders,body:new URLSearchParams({
        number:'GUARDIAN-TEST',name:'পরীক্ষার সদস্য',guardian_name:'পরীক্ষার অভিভাবক',
        birth_on:'1990-01-01',joined_on:'2026-01-01',current_address:'পরীক্ষার ঠিকানা',
        permanent_address:'পরীক্ষার ঠিকানা',mobile:'01700000001',
        nominee_name:'পরীক্ষার নমিনি',nominee_relationship:'স্বামী',nominee_mobile:'01700000002',
      })});
    assert.equal(registration.status,303);
    assert.equal(sql("SELECT guardian_name FROM vidyanidhi.members WHERE member_number='GUARDIAN-TEST'"),'পরীক্ষার অভিভাবক');
    const guardianProfile=await fetch(running.origin+registration.headers.get('location')+'&tab=documents',{headers:adminHeaders});
    assert.equal(guardianProfile.status,200);
    assert.match(await guardianProfile.text(),/পরীক্ষার অভিভাবক/);
    const refusedAdminSwitch=await fetch(running.origin+'/login?switch=1',{method:'POST',headers:adminHeaders,
      redirect:'manual',body:new URLSearchParams({email:'switch-manager@example.test',password})});
    assert.equal(refusedAdminSwitch.status,403,'admin cannot initiate a shared-PC switch');
    assert.equal((await fetch(running.origin+'/office/session',{method:'POST',headers:adminHeaders})).status,200);
    sql("INSERT INTO vidyanidhi.members(society_id,member_number,full_name,registered_by,area,status) VALUES ("+societyId+",'DIRECTORY-OLD','Former member',"+account+",'Test area','inactive')");
    async function checkDirectoryStatus(headers) {
      for (const view of ['', '&view=savings']) {
        const list = await fetch(running.origin+'/members?q=DIRECTORY-OLD'+view,{headers,redirect:'manual'});
        assert.equal(list.status,200);
        assert.match(await list.text(),/কোনো সদস্য পাওয়া যায়নি/);
        const archived = await fetch(running.origin+'/members?q=DIRECTORY-OLD&former=1'+view,{headers,redirect:'manual'});
        assert.equal(archived.status,200);
        assert.match(await archived.text(),/Former member/);
      }
    }
    await checkDirectoryStatus(adminHeaders);
    const handoverLogin = await fetch(running.origin+'/login',{method:'POST',redirect:'manual',headers:adminHeaders,
      body:new URLSearchParams({email:'switch-manager@example.test',password})});
    assert.equal(handoverLogin.status,303);
    let handoverCookie = handoverLogin.headers.get('set-cookie').split(';',1)[0];
    let from=sql("SELECT id FROM vidyanidhi.staff_accounts WHERE username='switch-manager@example.test';");
    const supervisedId=sql("SELECT id FROM vidyanidhi.staff_accounts WHERE username='switch-co@example.test';");
    sql('UPDATE vidyanidhi.staff_accounts SET can_manage_assignments=true WHERE id='+from+'; UPDATE vidyanidhi.staff_accounts SET supervising_manager_id='+from+' WHERE id='+supervisedId+';');
    const newMember=number=>sql("INSERT INTO vidyanidhi.members(society_id,member_number,full_name,registered_by,area) VALUES ("+societyId+",'"+number+"','Scope test member',"+from+",'Test area') RETURNING id;");
    const first=newMember('MANAGER-SCOPE-1'), second=newMember('MANAGER-SCOPE-2');
    sql('SELECT vidyanidhi.post_admission_fee('+societyId+','+account+','+first+',gen_random_uuid())');
    const managerHeaders={cookie:handoverCookie,origin:running.origin,'x-office-account':from,'content-type':'application/x-www-form-urlencoded'};
    await checkDirectoryStatus(managerHeaders);
    const scopePage=await fetch(running.origin+'/members/quick-assignment',{headers:managerHeaders});
    assert.equal(scopePage.status,200);
    assert.match(await scopePage.text(),/MANAGER-SCOPE-1/);
    const bulk=async members=>fetch(running.origin+'/members/quick-assignment',{method:'POST',redirect:'manual',headers:managerHeaders,body:new URLSearchParams([['officer',supervisedId],...members.map(id=>['member',id+':0'])])});
    const deniedBatch=await bulk([first,memberId]);
    assert.match(deniedBatch.headers.get('location'),/notice=forbidden/);
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.member_assignments WHERE member_id='+first),'0','mixed scope must not partially assign');
    const acceptedBatch=await bulk([first,second]);
    assert.match(acceptedBatch.headers.get('location'),/notice=saved/);
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.member_assignments WHERE member_id IN ('+first+','+second+') AND officer_id='+supervisedId+' AND released_at IS NULL'),'2');
    const deniedEdits=async(roleHeaders,ownId)=>{
      for(const path of ['/members/basic','/members/contact','/members/identity','/members/status','/members/delete']){
        for(const method of ['GET','POST']){
          const response=await fetch(running.origin+path+'?id='+first,{method,headers:roleHeaders,redirect:'manual',
            ...(method==='POST'?{body:new URLSearchParams({name:'Unauthorized',status:'closed',confirm_name:'Scope test member',confirm_number:'MANAGER-SCOPE-1'})}:{})});
          assert.equal(response.status,403,method+' '+path);
          await response.arrayBuffer();
        }
      }
      for(const [path,data] of [['/members/profile?id='+first,{}],['/admin/officer?id='+ownId,{display_name:'Unauthorized'}],
        [panelPath,{account_action:'disable',account_target:ownId,confirm:'yes'}],
        [panelPath,{account_action:'delete',account_target:ownId,confirm:'yes'}],['/photo-transfer/start',{kind:'officer',id:ownId}]]){
        const response=await postForm(path,data,roleHeaders);
        assert.equal(response.status,403,path);
        await response.arrayBuffer();
      }
      const panel=await fetch(running.origin+panelPath,{headers:roleHeaders,redirect:'manual'});
      assert.equal(panel.status,403); await panel.arrayBuffer();
      for(const kind of ['members','officers']){
        const path='/office/admin/factory-reset?kind='+kind;
        assert.equal((await fetch(running.origin+path,{headers:roleHeaders,redirect:'manual'})).status,403);
        assert.equal((await postForm(path,{action:'commit',pin:'4832'},roleHeaders)).status,403);
      }
    };
    await deniedEdits(managerHeaders,from);
    const unusedOfficer=sql("INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required) VALUES ("+societyId+",'delete-fixture@example.test','fixture','credit_officer',false,false) RETURNING id;");
    const deleteOfficer=actor=>'SELECT vidyanidhi.delete_officer_account('+societyId+','+actor+','+unusedOfficer+",'delete-fixture@example.test');";
    const testMember=newMember('DELETE-FIXTURE');
    const deleteMember=actor=>'SELECT vidyanidhi.delete_member_profile('+societyId+','+actor+','+testMember+",'DELETE-FIXTURE');";
    assert.throws(()=>sql(deleteOfficer(from)),/Admin only/);
    assert.throws(()=>sql(deleteMember(from)),/Admin only/);
    assert.throws(()=>sql('SELECT vidyanidhi.delete_member_profile('+societyId+','+account+','+first+",'MANAGER-SCOPE-1');"),/foreign key constraint/);
    assert.equal(sql(deleteMember(account)),'t');
    assert.equal(sql(deleteOfficer(account)),'t');
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.audit_events WHERE event_type='officer_deleted' AND target='"+unusedOfficer+"';"),'1');
    const dashboardWithRestrictedLinks=async(headers,staffId,keys,memberAssignment=false)=>{
      const original=keys.filter(key=>sql("SELECT vidyanidhi.has_permission("+societyId+","+staffId+",'"+key+"')")==='t');
      try {
        for(const key of original) sql("SELECT vidyanidhi.set_staff_permission("+societyId+","+account+","+staffId+",'"+key+"',false)");
        if(memberAssignment)sql('UPDATE vidyanidhi.staff_accounts SET can_manage_assignments=false WHERE id='+staffId);
        const dashboard=await fetch(running.origin+'/office',{headers,redirect:'manual'});
        assert.equal(dashboard.status,200);
        const html=await dashboard.text();
        for(const href of ['/reports/opening-balances','/members/quick-assignment','/reports/cashbook','/collection','/reports/loan-arrears','/reports/expenses']){
          assert.ok(!html.includes('href="'+href+'"')&&!html.includes('href="'+href+'?'),href+' must not be offered without permission');
        }
        const loans=await fetch(running.origin+'/loans',{headers,redirect:'manual'});
        assert.equal(loans.status,200);
        assert.doesNotMatch(await loans.text(),/href="\/loans\/new(?:[?"#])/);
      } finally {
        for(const key of original) sql("SELECT vidyanidhi.set_staff_permission("+societyId+","+account+","+staffId+",'"+key+"',true)");
        if(memberAssignment)sql('UPDATE vidyanidhi.staff_accounts SET can_manage_assignments=true WHERE id='+staffId);
      }
    };
    const restrictedKeys=['collection.entry','cashbook.view','report.view','expense.entry','loan.apply'];
    await dashboardWithRestrictedLinks(managerHeaders,from,restrictedKeys,true);
    const coLogin=await postForm('/login',{email:'switch-co@example.test',password},{origin:running.origin});
    assert.equal(coLogin.status,303);
    const coHeaders={...managerHeaders,cookie:coLogin.headers.get('set-cookie').split(';',1)[0],'x-office-account':supervisedId};
    await deniedEdits(coHeaders,supervisedId);
    await dashboardWithRestrictedLinks(coHeaders,supervisedId,restrictedKeys);
    await postForm('/logout',{},coHeaders);
    const picker=await fetch(running.origin+'/loans/new?q=MANAGER-SCOPE',{headers:managerHeaders});
    const pickerHtml=await picker.text();
    assert.match(pickerHtml,/MANAGER-SCOPE-1/);
    assert.ok(pickerHtml.includes('href="/loans/new?id='+first+'"'));
    assert.ok(!pickerHtml.includes('href="/loans/new?id='+second+'"'));
    assert.ok(pickerHtml.includes('href="/members/profile?id='+second+'"'));
    assert.match(pickerHtml,/ভর্তি ফি বাকি/);
    const unpaidProfile=await fetch(running.origin+'/members/profile?id='+second,{headers:managerHeaders});
    assert.equal(unpaidProfile.status,200);
    assert.ok(!(await unpaidProfile.text()).includes('href="/loans/new?id='+second+'"'));
    const form=await fetch(running.origin+'/loans/new?id='+first,{headers:managerHeaders});
    assert.equal(form.status,200);
    const request=/name="request_id" value="([^"]+)"/.exec(await form.text())?.[1];
    assert.ok(request);
    const loan=await fetch(running.origin+'/loans/new?id='+first,{method:'POST',redirect:'manual',headers:managerHeaders,body:new URLSearchParams({amount:'1000',purpose:'Scope test',frequency:'daily',request_id:request})});
    assert.equal(loan.status,303);
    assert.equal(sql('SELECT submitted_by FROM vidyanidhi.loan_applications WHERE member_id='+first),from);
    assert.equal((await fetch(running.origin+'/loans/new?id='+memberId,{headers:managerHeaders})).status,404);
    const pins=(data,path='/office/staff-pins')=>fetch(running.origin+path,{method:'POST',headers:managerHeaders,redirect:'manual',body:new URLSearchParams(data)});
    assert.equal((await pins({password,new_pin:'4321'})).status,303);
    const manage={target:supervisedId,pin:'4832',password,action:'reset'};
    const controlLogin=await postForm('/login',{email:'session@example.test',password},{origin:running.origin});
    assert.equal(controlLogin.status,303);
    const controlHeaders={...adminHeaders,cookie:controlLogin.headers.get('set-cookie').split(';',1)[0]};
    const adminPins=data=>postForm('/office/staff-pins',data,controlHeaders);
    assert.equal((await pins(manage)).status,403);
    assert.equal((await pins({...manage,password:'wrong'})).status,403);
    assert.equal((await pins({...manage,pin:'1234'})).status,403);
    assert.equal((await pins({...manage,target:from})).status,403);
    const issue=async()=>{
      const res=await adminPins(manage);
      assert.equal(res.status,200);
      return (await res.text()).match(/class="pin-secret">([0-9]{4})</)[1];
    };
    await issue();
    const attempt=pin=>pins({email:'switch-co@example.test',pin},'/login?switch=1');
    for(let i=1;i<=5;i++){
      const failedPin=await attempt('0000');
      assert.equal(failedPin.status,i===5?423:401);
      assert.match(await failedPin.text(),i===5?/১৫ মিনিট/:/PIN ভুল/);
    }
    assert.equal(sql("SELECT pin_locked_until>now()+interval '14 minutes' FROM vidyanidhi.staff_accounts WHERE id="+supervisedId),'t');
    assert.equal((await attempt('0000')).status,423);
    assert.equal((await adminPins({...manage,action:'unlock'})).status,303);
    const oneTime=await issue();
    const audit=await fetch(running.origin+'/reports/audit',{headers:managerHeaders});
    assert.equal(audit.status,200);
    const auditHtml=await audit.text();
    assert.match(auditHtml,/PIN লক [(]৫ বার ভুল[)] · switch-co@example.test/);
    assert.match(auditHtml,/PIN লক খোলা · switch-co@example.test/);
    assert.match(auditHtml,/class="audit-pin-reset"[^]*?PIN রিসেট · switch-co@example.test[^]*?session@example.test [(]অ্যাডমিন[)][^]*?অফিস পিসি/);
    assert.equal(auditHtml.split('class="audit-pin-reset"').length,2);
    assert.doesNotMatch(auditHtml.split('<tbody>').at(-1).split('</tbody>')[0],/pin_hash|pin-secret|scrypt\$/);
    assert.equal((await attempt(oneTime)).status,401,'must replace temporary PIN');
    for (const email of ['switch-co@example.test','switch-manager@example.test']) {
      const switchHeaders={cookie:handoverCookie,origin:running.origin,'x-office-account':from,
        'content-type':'application/x-www-form-urlencoded'};
      const refusedAdminTarget=await fetch(running.origin+'/login?switch=1',{method:'POST',headers:switchHeaders,
        redirect:'manual',body:new URLSearchParams({email:'session@example.test',password})});
      assert.equal(refusedAdminTarget.status,403,'admin cannot be selected via a handover');
      const refusedAdminPicker=await fetch(running.origin+'/logout?next_email=session%40example.test',
        {method:'POST',redirect:'manual',headers:switchHeaders});
      assert.equal(refusedAdminPicker.headers.get('location'),'/office');
      const handover=await fetch(running.origin+'/logout?next_email='+encodeURIComponent(email),
        {method:'POST',redirect:'manual',headers:switchHeaders});
      assert.equal(handover.status,303);
      assert.equal(handover.headers.get('set-cookie'),null,'the picker did not revoke the session');
      assert.match(handover.headers.get('location'),/switch=1/);
      assert.equal((await fetch(running.origin+handover.headers.get('location'),{headers:switchHeaders})).status,200);
      assert.equal((await fetch(running.origin+'/office/session',{method:'POST',headers:switchHeaders})).status,200);
      const failed=await fetch(running.origin+'/login?switch=1',{method:'POST',headers:switchHeaders,
        redirect:'manual',body:new URLSearchParams({email,password:'wrong-password'})});
      assert.equal(failed.status,401);
      assert.equal((await fetch(running.origin+'/office/session',{method:'POST',headers:switchHeaders})).status,200);
      const accepted=await fetch(running.origin+'/login?switch=1',{method:'POST',headers:switchHeaders,
        redirect:'manual',body:new URLSearchParams(email==='switch-co@example.test'?{email,pin:oneTime,new_pin:'0123'}:{email,password})});
      assert.equal(accepted.status,303);
      assert.equal((await fetch(running.origin+'/office/session',{method:'POST',headers:switchHeaders})).status,401);
      handoverCookie=accepted.headers.get('set-cookie').split(';',1)[0];
      from=sql("SELECT id FROM vidyanidhi.staff_accounts WHERE username='"+email+"';");
      assert.equal((await fetch(running.origin+'/office/session',{method:'POST',
        headers:{...switchHeaders,cookie:handoverCookie,'x-office-account':from}})).status,200);
    }
    const idlePost=(path,headers,data={})=>fetch(running.origin+'/office/'+path,{method:'POST',headers,body:new URLSearchParams(data)});
    const finalHeaders={...managerHeaders,cookie:handoverCookie,'x-office-account':from};
    assert.equal((await idlePost('lock',{...finalHeaders,'x-office-account':supervisedId})).status,409);
    const locked=await idlePost('lock',finalHeaders);
    assert.equal(locked.status,200);
    const {challenge}=await locked.json();
    assert.equal(challenge.length,64);
    assert.equal((await idlePost('session',finalHeaders)).status,401);
    const unlockHeaders={...finalHeaders,cookie:''};
    assert.equal((await idlePost('unlock',{...unlockHeaders,'x-office-account':supervisedId},{challenge,pin:'4321'})).status,401);
    assert.equal((await idlePost('unlock',unlockHeaders,{challenge,pin:'3210'})).status,403);
    const unlocked=await idlePost('unlock',unlockHeaders,{challenge,pin:'4321'});
    assert.equal(unlocked.status,200);
    handoverCookie=unlocked.headers.get('set-cookie').split(';',1)[0];
    assert.notEqual(handoverCookie,finalHeaders.cookie);
    assert.equal((await idlePost('unlock',unlockHeaders,{challenge,pin:'4321'})).status,401);
    assert.equal((await idlePost('session',{...finalHeaders,cookie:handoverCookie})).status,200);
    const handoverOut=await fetch(running.origin+'/logout',{method:'POST',redirect:'manual',
      headers:{cookie:handoverCookie,origin:running.origin}});
    assert.equal(handoverOut.status,303);
    const memberResetPath='/office/admin/factory-reset?kind=members';
    const officerResetPath='/office/admin/factory-reset?kind=officers';
    const resetPreview=async(path,scope,target)=>{
      const preview=await postForm(path,{action:'preview',scope,...(target?{target}:{})},controlHeaders);
      assert.equal(preview.status,200);
      return (await preview.text()).match(/name="key" value="([^"]+)"/)[1];
    };
    const resetCommit=(path,key,pin='4832')=>postForm(path,{action:'commit',key,pin,confirm:'yes'},controlHeaders);
    const historicalTables=['journal_entries','journal_lines','member_collections','loan_applications','member_assignments'];
    const historicalCounts=historicalTables.map(table=>sql('SELECT count(*) FROM vidyanidhi.'+table));
    const auditCutoff=sql('SELECT max(id) FROM vidyanidhi.audit_events');
    const previousAuditCount=sql('SELECT count(*) FROM vidyanidhi.audit_events');
    sql("UPDATE vidyanidhi.members SET full_name='Private name',national_id='1111111111',photo_type='image/png',photo_bytes=decode('00','hex') WHERE id="+first);
    sql("UPDATE vidyanidhi.members SET full_name='Other private name' WHERE id="+second);
    sql("INSERT INTO vidyanidhi.member_identity_documents(society_id,member_id,front_type,front_bytes,back_type,back_bytes) VALUES ("+societyId+","+first+",'image/png',decode('00','hex'),'image/png',decode('00','hex'));");
    const selectedMemberKey=await resetPreview(memberResetPath,'selected',first);
    assert.equal((await resetCommit(memberResetPath,selectedMemberKey,'0000')).status,403);
    assert.equal(sql('SELECT full_name FROM vidyanidhi.members WHERE id='+first),'Private name');
    assert.equal((await resetCommit(memberResetPath,selectedMemberKey)).status,200);
    assert.equal(sql('SELECT full_name FROM vidyanidhi.members WHERE id='+first),'সদস্য MANAGER-SCOPE-1');
    assert.equal(sql('SELECT (national_id IS NULL AND photo_bytes IS NULL) FROM vidyanidhi.members WHERE id='+first),'t');
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.member_identity_documents WHERE member_id='+first),'0');
    assert.equal(sql('SELECT full_name FROM vidyanidhi.members WHERE id='+second),'Other private name');
    assert.equal((await resetCommit(memberResetPath,selectedMemberKey)).status,409);
    assert.equal((await resetCommit(memberResetPath,await resetPreview(memberResetPath,'all'))).status,200);
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.members WHERE full_name<>'সদস্য '||member_number"),'0');

    sql("UPDATE vidyanidhi.staff_accounts SET display_name='Private officer',allow_photo_sync=false WHERE id IN("+supervisedId+","+managerId+");");
    assert.equal((await resetCommit(officerResetPath,await resetPreview(officerResetPath,'selected',supervisedId))).status,200);
    assert.equal(sql('SELECT (display_name IS NULL AND pin_hash IS NULL AND allow_photo_sync) FROM vidyanidhi.staff_accounts WHERE id='+supervisedId),'t');
    assert.equal(sql('SELECT display_name FROM vidyanidhi.staff_accounts WHERE id='+managerId),'Private officer');
    assert.equal((await resetCommit(officerResetPath,await resetPreview(officerResetPath,'all'))).status,200);
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.staff_accounts WHERE role IN ('manager','credit_officer') AND display_name IS NOT NULL"),'0');
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.staff_accounts WHERE role='admin' AND pin_hash IS NOT NULL"),'1');
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.audit_events WHERE event_type='member_factory_reset' AND target='"+first+"'"),'2');
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.audit_events WHERE event_type='officer_factory_reset' AND target='"+supervisedId+"'"),'2');
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.audit_events WHERE id<='+auditCutoff),previousAuditCount);
    assert.deepEqual(historicalTables.map(table=>sql('SELECT count(*) FROM vidyanidhi.'+table)),historicalCounts);

    const controlLogout=await postForm('/logout',{},controlHeaders);
    assert.equal(controlLogout.status,303);
    await controlLogout.arrayBuffer();
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.audit_events WHERE event_type='officer_switch';"),'2');
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.staff_sessions;'),'0');
  } finally { if (running.app.exitCode===null && running.app.signalCode===null) await stop(running.app); }
});
