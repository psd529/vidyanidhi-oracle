import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { officerSwitchPanel, acquireCheckSlot, releaseCheckSlot, bnNum, bnTaka, bnDay, bnDateTime, assignmentPage, memberPage, memberMissingGroups, photoTransferProgress, securityHeaders, loginPage, adminMasterPage, databaseName, tesseractUnavailable, settlementProfitCap, termDepositSettlementPage, cashbookPage, collectionPage, dashboardInsight, dailyReportPage, renderMemberDirectory, collectionDenialMessage, collectionChangeNote, monthlyChart, closingModuleFocus, collectionDeskPage, depositModuleFocus, expenseModuleFocus, expensePage, loanScheduleRows, receiptAmountWords, loanDirectory, loanModuleFocus, memberProfileFocus, profileRingPanel, officeDashboard, officerPanel, setupSequence, mobileWorkspaceNavigation, normalizedAmount, officeSessionHash, readForm, startPhotoTransfer, transferredPhoto, consumeTransferredPhoto, sectionNavigation, simpleNavigation, server } from '../server.mjs';

test('accepts Bangla digits and valid groups without changing paisa', () => {
  for (const [value, expected] of [['৫০০','500'], ['12,500','12500'], ['১২,৫০,০০০.৫০','1250000.50']]) {
    assert.equal(normalizedAmount(value), expected);
  }
  for (const value of ['12,3,45','1.234','-5','0','1e3','1,00']) {
    assert.equal(normalizedAmount(value), null);
  }
  assert.equal(normalizedAmount('০', true), '0');
});

test('office session status requires an authenticated same-origin request', async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const expired = await fetch(origin + '/office/session', {method:'POST', headers:{origin}});
    assert.equal(expired.status, 401);
    assert.deepEqual(await expired.json(), {error:'expired'});
    assert.equal(expired.headers.get('set-cookie'), null);
    assert.match(expired.headers.get('content-security-policy'), new RegExp(officeSessionHash.replace(/[+]/g,'\\+')));
    const noOrigin = await fetch(origin + '/office/session?continue=1', {method:'POST'});
    assert.equal(noOrigin.status, 403);
    await noOrigin.arrayBuffer();
    const badLogin = await fetch(origin + '/login', {
      method:'POST', headers:{origin:'https://unrelated.example'},
      body:new URLSearchParams({email:'test@example.test',password:'test-password'}),
    });
    assert.equal(badLogin.status, 403);
    assert.match(await badLogin.text(), /লগইন পাতাটি আবার খুলে চেষ্টা করুন/);
    const memberPage = await fetch(origin+'/members?page=2',{redirect:'manual'});
    assert.equal(memberPage.headers.get('location'),'/login?next=%2Fmembers%3Fpage%3D2');
    const login = await fetch(origin+memberPage.headers.get('location'));
    assert.match(await login.text(),/action="\/login\?next=%2Fmembers%3Fpage%3D2"/);
    const signIn = await fetch(origin+'/login?next=%2F%2Fexample.invalid');
    assert.match(await signIn.text(),/action="\/login"/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('form body read has a deadline and reports timeout distinctly from too-large', async () => {
  const slow = { setEncoding: () => (async function* () {
    yield 'email=a';
    await new Promise(resolve => { const timer = setTimeout(resolve, 1000); timer.unref(); });
    yield 'b';
  })() };
  const started = Date.now();
  assert.equal(await readForm(slow, 4096, 50), null);
  assert.equal(slow.formTimedOut, true);
  assert.ok(Date.now() - started < 500, 'deadline must cut the read, not wait for the body');

  const normal = { setEncoding: () => (async function* () { yield 'email=a%40b.test&password=123456'; })() };
  assert.equal((await readForm(normal, 4096, 1000)).get('password'), '123456');
  assert.equal(normal.formTimedOut, undefined);

  const big = { setEncoding: () => (async function* () { yield 'x'.repeat(5000); })() };
  assert.equal(await readForm(big, 4096, 1000), null);
  assert.equal(big.formTimedOut, undefined);
});

test('two slow-drip login bodies do not lock out a normal login', async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const drips = [];
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const drip = () => {
      const req = httpRequest(origin + '/login', { method: 'POST', headers: {
        origin, 'content-type': 'application/x-www-form-urlencoded', 'content-length': '200',
      } });
      req.on('error', () => {});
      const response = new Promise(resolve => req.on('response', res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }));
      req.write('email=slow%40example.test&password=');
      drips.push(req);
      return response;
    };
    const dripResponses = [drip(), drip()];
    // Let both handlers enter the body read; before the fix they held both
    // global check slots and the normal login below got 429.
    await new Promise(resolve => setTimeout(resolve, 300));
    const normal = await fetch(origin + '/login', { method: 'POST', headers: {
      origin, 'content-type': 'application/x-www-form-urlencoded',
    }, body: 'email=normal@example.test&password=123456' });
    assert.notEqual(normal.status, 429, 'normal login must not be locked out by slow bodies');
    await normal.text();
    // The drip itself is cut by the body deadline with the real reason.
    const cut = await dripResponses[0];
    assert.equal(cut.status, 408);
    assert.match(cut.body, /সংযোগ ধীর হওয়ায় তথ্য পৌঁছায়নি/);
  } finally {
    for (const req of drips) req.destroy();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('one nine-section shell is filtered by role without hiding daily work', () => {
  const sections = html => [...html.matchAll(/data-section="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(sections(sectionNavigation('admin','admin-dashboard')), [
    'today','members','collection','loans','deposits','accounts','reports','administration',
  ]);
  assert.deepEqual(sections(sectionNavigation('manager','office')), [
    'today','members','collection','loans','deposits','accounts','reports','administration',
  ]);
  assert.deepEqual(sections(sectionNavigation('credit_officer','collection')), [
    'today','members','collection','loans','deposits','reports',
  ]);

  const manager = sectionNavigation('manager','deposits');
  assert.match(manager, /সঞ্চয় ও বিনিয়োগ/);
  assert.match(manager, /ডিপিএস ও এফডিআর/);
  assert.doesNotMatch(manager, /প্রারম্ভিক হিসাব|অফিসার ও পারমিশন/);
  assert.match(manager,/দ্রুত সদস্য বরাদ্দ/);

  const officer = sectionNavigation('credit_officer','collection');
  assert.match(officer, /সদস্যভিত্তিক সঞ্চয়/);
  assert.doesNotMatch(officer, /ডিপিএস ও এফডিআর|খরচ ও দায়|হিসাব ও সেটআপ|রিপোর্ট ও অডিট/);
  assert.match(sectionNavigation('credit_officer','reports'), /href="\/reports\/daily" aria-current="page"/);
});

test('mobile dock keeps loans in More for credit officers', () => {
  for (const role of ['admin','manager','credit_officer']) {
    const html = mobileWorkspaceNavigation(role,'savings');
    if (role==='credit_officer') {
      assert.equal((html.match(/class="mobile-tab"/g)||[]).length,4);
      assert.match(html,/হোম[\s\S]*সদস্য[\s\S]*আদায়[\s\S]*আরও[\s\S]*href="\/loans"/);
      assert.match(mobileWorkspaceNavigation(role,'loans'),/<details class="mobile-more" data-current>/);
      continue;
    }
    assert.equal((html.match(/class="mobile-tab"/g) || []).length, 5);
    assert.match(html, /আজকের কাজ[\s\S]*সদস্য[\s\S]*আদায়[\s\S]*ঋণ[\s\S]*আরও/);
    assert.match(html, /<details class="mobile-more" data-current>/);
    assert.match(html, /আরও কাজ/);
  }
});


test('aday desk has one entry path and only three status numbers', () => {
  const report = {
    display_name:'পরীক্ষা অফিসার', has_photo:false, mobile:0, total:'1250', members:1,
    officers:[{id:'7',role:'credit_officer',display_name:'পরীক্ষা অফিসার',members:2}],
    rows:[
      {id:'11',assignment_id:'21',officer_id:'7',officer_role:'credit_officer',officer_name:'পরীক্ষা অফিসার',full_name:'পরীক্ষার সদস্য',member_number:'TEST-1',joined_on:null,has_photo:false,loan_cycles:1,due:{number:1,count:12,amount:'500'},receipt_id:null,entry_source:null,installment_total:'0',savings_total:'0',eligible:true,receipt_cycle:null},
      {id:'12',assignment_id:'22',officer_id:'7',officer_role:'credit_officer',officer_name:'পরীক্ষা অফিসার',full_name:'জমা দেওয়া সদস্য',member_number:'TEST-2',joined_on:null,has_photo:false,loan_cycles:0,due:null,receipt_id:'99',entry_source:'mobile',installment_total:'0',savings_total:'1250',eligible:true,receipt_cycle:null},
    ],
  };
  const html = collectionDeskPage('2026-12-15', report, {role:'credit_officer',canCollect:true,sharedPc:false}, '7', {
    today:'2026-12-15', officer:'', term:'', device:'mobile', notice:'',
  });
  assert.match(html, /আজকের মোট আদায়[\s\S]*জমা হয়েছে[\s\S]*জমা বাকি/);
  assert.match(html, /id="collection-member-search"/);
  assert.equal((html.match(/action="\/collection\/quick"/g) || []).length, 1);
  assert.doesNotMatch(html, /দ্রুত কালেকশন ফর্ম|Quick Collection Entry|Member Details|একটি পিসি · একাধিক কর্মকর্তা/);
  assert.match(html, /<th scope="col">সদস্য<\/th><th scope="col">অবস্থা<\/th><th scope="col">আজকের হিসাব<\/th><th scope="col">কাজ<\/th>/);
});


test('dashboard shows one focus, three numbers, and folds details', () => {
  const admin = adminMasterPage('2026-12-15', {
    cash:2500,bank:12000,total:1250,active_members:154,members:167,members_collected:1,
    overdue:0,outstanding:0,loan_pending:1,second_pending:0,member_changes:0,closing_pending:0,
    staff:6,managers:2,credit_officers:3,setup:{unnamed:0,unassigned:154,incomplete:154,opening_posted:false},
    officers:[],mobile:500,desktop:750,total_savings:42000,active_loans:96,
    trend:[{day:'2026-12-14',total:1000},{day:'2026-12-15',total:1250}],
    monthly:[{month:'2026-11-01',total:9000},{month:'2026-12-01',total:1250}],
  }, '1');
  assert.match(admin, /এখনকার প্রধান কাজ[\s\S]*সদস্য বরাদ্দ[\s\S]*১৫৪ জন সদস্য বরাদ্দের অপেক্ষায়/);
  assert.equal((admin.match(/<dl class="admin-kpis">[\s\S]*?<\/dl>/)?.[0].match(/class="admin-card"/g) || []).length, 5);
  assert.match(admin, /আজকের আদায়[\s\S]*গতকালের চেয়ে \+২৫%[\s\S]*আজ বিতরণ[\s\S]*বকেয়া কিস্তি[\s\S]*নগদ স্থিতি[\s\S]*ঝুঁকি\/বীমা তহবিল[\s\S]*মাসিক আদায় \(গত ৬ মাস\)/);
  assert.doesNotMatch(admin, /আদায়ের হার|লক্ষ্য ৯৫/);
  assert.doesNotMatch(admin, /হিসাব-বৃক্ষ/);
  assert.match(admin, /অনুমোদনের অপেক্ষায়[\s\S]*লাইভ স্টাফ/);
  assert.match(admin, /<details class="dashboard-more"><summary>আরও তথ্য দেখুন<\/summary>/);

  const officer = officeDashboard('credit_officer','2026-12-15',{
    display_name:'পরীক্ষা অফিসার',has_photo:false,active_members:10,collected_members:3,total:1500,
    cash:null,bank:null,pending:0,new_members:0,loans:0,arrears_count:0,officers:[],recent:[],
    weekly:[{day:'2026-12-15',amount:1500}],
  },'7','',true);
  assert.match(officer, /আদায় শুরু করুন[\s\S]*৭ জন সদস্যের আদায় এখনো বাকি/);
  assert.doesNotMatch(officer, /হিসাব-বৃক্ষ/);
  assert.match(officer, /আজকের মোট আদায়[\s\S]*বাকি[\s\S]*আদায় হয়েছে[\s\S]*বকেয়া/);
  assert.doesNotMatch(officer, /Quick Tasks|Cash in Hand|Bank Balance/);
  assert.match(officer, /<details class="dashboard-more"><summary>আরও তথ্য দেখুন<\/summary>/);
  const emptySummary={display_name:'পরীক্ষা',has_photo:false,active_members:0,collected_members:0,total:0,
    cash:null,bank:null,pending:0,new_members:0,loans:0,arrears_count:0,officers:[],recent:[],unassigned:0,
    opening_posted:false,weekly:[{day:'2026-12-15',amount:0}]};
  for(const role of ['credit_officer','manager']){
    const empty=officeDashboard(role,'2026-12-15',emptySummary,'7','',true);
    assert.doesNotMatch(empty,/href="\/reports\/opening-balances(?:[?"#])/);
    assert.doesNotMatch(empty,/প্রারম্ভিক জের যোগ করুন|প্রারম্ভিক হিসাব দেখুন/);
  }
  assert.match(dashboardInsight([0],[]),/href="\/reports\/opening-balances"/);
});


test('member profile focus puts arrears, today, missing info in order', () => {
  assert.equal(memberProfileFocus({status:'active',overdue:500,today:2400,missing:['যোগাযোগ'],canCollect:true,canEdit:true}).title,'বকেয়া কিস্তিতে নজর দিন');
  assert.equal(memberProfileFocus({status:'active',overdue:0,today:2400,missing:['যোগাযোগ'],canCollect:true,canEdit:true}).title,'আজকের কিস্তি বাকি');
  assert.equal(memberProfileFocus({status:'active',overdue:0,today:0,missing:['যোগাযোগ'],canCollect:true,canEdit:true}).title,'সদস্যের তথ্য পূর্ণ করুন');
  assert.equal(memberProfileFocus({status:'active',overdue:0,today:0,missing:[],canCollect:true,canEdit:true}).title,'সব ঠিক আছে');
});


test('remaining modules choose one honest focus', () => {
  assert.equal(loanModuleFocus({pending:2,role:'manager'}).title,'ঋণ সিদ্ধান্ত বাকি');
  assert.equal(loanModuleFocus({pending:0,role:'manager'}).title,'বকেয়া ঋণে নজর দিন');
  assert.equal(depositModuleFocus({kind:'fdr',policyMissing:true}).title,'এফডিআর নীতিমালা সংরক্ষণ করুন');
  assert.equal(depositModuleFocus({kind:'fdr',unposted:1,maturing:1,total:3}).title,'এফডিআর জমা পোস্ট বাকি');
  assert.equal(depositModuleFocus({kind:'dps',maturing:1,total:3}).title,'মেয়াদ কাছে এসেছে');
  assert.equal(expenseModuleFocus({pending:500,total:1000}).title,'পরিশোধ বাকি আছে');
  assert.equal(closingModuleFocus({todayClosed:false}).title,'আজকের নগদ মেলান');
  assert.equal(closingModuleFocus({todayClosed:true,monthClosed:true,yearClosed:true,closedMonths:12}).title,'সব সমাপনী হয়েছে');
});

test('loan directory is Bengali-first with one focus and three numbers', () => {
  const html=loanDirectory([],{pending:2,approved:3,max_cycle:2,has_photo:false,display_name:'পরীক্ষা'},[],'manager','1',{},1);
  assert.match(html,/ঋণের ডাল[\s\S]*ঋণ সিদ্ধান্ত বাকি/);
  assert.equal((html.match(/class="module-three"/g)||[]).length,1);
  assert.doesNotMatch(html,/Member Info|Loan Cycle|CO Recommendation|>Status<|>Actions<|পেন্ডিং|অ্যাকশন|স্ট্যাটাস/);
});

test('live audit regressions stay fixed', async () => {
  const source = await import('node:fs').then(fs => fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8'));
  assert.doesNotMatch(source, /eyebrow:'শিকড় ও কাণ্ড',\.\.\.closingModuleFocus\(\{todayClosed:Boolean\(data\.today\)[^}]*\}\),numbers:\[\n      \['আজকের সমাপনী',data\.today\?'হয়েছে':'বাকি',data\.latest\?'সর্বশেষ '\+showDay\(data\.latest\):'এখনো সমাপনী নেই'\],\n      \['মাসের সমাপনী'/);
  const mobile = mobileWorkspaceNavigation('admin', 'members');
  for (const href of ['/office','/reports/daily','/members/quick-assignment','/loans/second','/reports/loan-arrears']) assert.match(mobile, new RegExp(href.replaceAll('/', '\\/')));
  assert.doesNotMatch(source, /Admin Member Management|Date & Time|সক্রিয় \(Active\)/);
});

test('setup sequence is one senior order with progress', () => {
  const seq=setupSequence({unnamed:3,unassigned:154,incomplete:154,opening_posted:false,dps_policy:false,fdr_policy:false,holidays:0},
    {managers:2,credit_officers:1,active_members:154});
  assert.deepEqual(seq.steps.map(step=>step.title),
    ['অফিসারের নাম','সদস্য বরাদ্দ','সদস্যের প্রোফাইল','প্রারম্ভিক হিসাব','ডিপিএস/এফডিআর নীতিমালা','বন্ধের দিন']);
  assert.equal(seq.done,0); assert.equal(seq.total,6); assert.equal(seq.next.title,'অফিসারের নাম');
  const later=setupSequence({unnamed:0,unassigned:0,incomplete:0,opening_posted:true,dps_policy:true,fdr_policy:false,holidays:0},
    {managers:1,credit_officers:1,active_members:10});
  assert.equal(later.done,4); assert.equal(later.next.href,'/reports/term-deposits/policy?kind=fdr');
});

test('video gaps: task cards dedupe, chart tooltip, cashbook Bengali scale, vessels, login audit decoupled', async () => {
  const insight=dashboardInsight([100,200],[{title:'কাজ',detail:'১টি',href:'/loans'},{title:'কাজ',detail:'১টি',href:'/loans'}]);
  assert.equal((insight.match(/class="insight-task-card"/g)||[]).length,1);
  assert.match(insight,/data-label="আদায় ৳২০০"[\s\S]*<title>আদায় ৳২০০<\/title>/);
  const cash=cashbookPage('2026-12-15',{opening:'200.00',received:'1500.00',paid:'700.00',closing:'1000.00',counted:'1000.00',accounts:[],recent:[],more:false,debit:'1500.00',credit:'1500.00'},'admin');
  assert.match(cash,/আগের বইয়ের নগদ ৳২০০\.০০ \+ প্রাপ্তি ৳১,৫০০\.০০ − প্রদান ৳৭০০\.০০ = বইয়ের নগদ ৳১,০০০\.০০/);
  assert.match(cash,/data-balanced="1"[\s\S]*প্রাপ্তি \+ আগের নগদ[\s\S]*৳১,৭০০\.০০[\s\S]*প্রদান \+ গোনা নগদ[\s\S]*৳১,৭০০\.০০[\s\S]*মিলেছে ✓[\s\S]*বই ৳১,০০০ · গোনা ৳১,০০০ · পার্থক্য ৳০/);
  const openCash=cashbookPage('2026-12-15',{opening:'200.00',received:'1500.00',paid:'700.00',closing:'1000.00',counted:null,accounts:[],recent:[],more:false,debit:'1500.00',credit:'1500.00'},'admin');
  assert.doesNotMatch(openCash,/মিলেছে ✓/);
  assert.match(openCash,/দিন বন্ধ হয়নি/);
  assert.match(cash,/৳১,৫০০\.০০/);
  assert.doesNotMatch(cash,/৳1500/);
  const page=collectionPage({id:'1',full_name:'করিম',member_number:'১',assignment_id:'2',installment_due:'1000'},[]);
  assert.match(page,/aday-vessels[\s\S]*data-vessel="installment"[\s\S]*data-vessel="savings"/);
  const source=await import('node:fs').then(fs=>fs.readFileSync(new URL('../server.mjs',import.meta.url),'utf8'));
  assert.match(source,/History\/audit are best-effort/);
  assert.doesNotMatch(source,/audit AS \(INSERT INTO vidyanidhi\.audit_events[\s\S]{0,200}staff_signed_in/);
  assert.match(source,/accountRole==='admin' \? '\/office\/admin-dashboard'/);
  assert.match(source,/dynamic-island|liquid-pill|qr-countdown span|officer-carousel/);
});

test('verification gaps: login history decoupled, QR expiry, permissions, officer switch, unassigned aday', async () => {
  const source=await import('node:fs').then(fs=>fs.readFileSync(new URL('../server.mjs',import.meta.url),'utf8'));
  assert.doesNotMatch(source,/history AS \(INSERT INTO vidyanidhi\.staff_login_history/);
  assert.match(source,/existing && !existing\.temporary[\s\S]*redirect\(response,next\|\|'\/office'\)/);
  assert.match(source,/data-expires=.*transfer\.expires/); assert.match(source,/remaining:Math\.max\(0,transfer\.expires-Date\.now\(\)\)/);
  assert.match(source, /id="qr-sync-status" role="status"/);
  assert.match(source,/qrAllowed=panel\.settings\.mobile_photo_sync&&device\.allow_photo_sync&&device\.allow_mobile_collection/);
  assert.match(source,/মোবাইল লগইন QR তৈরি করা হয়নি/);
  const emptyChart=dashboardInsight([0,0],[]);
  assert.match(emptyChart,/empty-state/);
  assert.match(emptyChart,/প্রারম্ভিক জের যোগ করুন/);
  assert.doesNotMatch(emptyChart,/insight-line/);
  assert.match(dashboardInsight([100,200],[]),/insight-tracer[\s\S]*animateMotion dur="0\.9s"/);
  const panel=officerPanel({accounts:[{id:'9',email:'m@example.com',display_name:'ম্যানেজার এক',role:'manager',enabled:true,password_change_required:false,member_count:0,can_register_members:true,can_manage_assignments:false,can_collect_members:true,can_edit_members:true,can_delete_members:false,allow_desktop_collection:true,allow_mobile_collection:false,allow_photo_sync:true,supervising_manager_id:null}],settings:{mobile_photo_sync:true},edit:'9',accountId:'1',operator:{}});
  for (const label of ['ডেস্কটপ এন্ট্রি','মোবাইলে আদায়','আদায় এন্ট্রি','নতুন সদস্য','সদস্য বরাদ্দ']) assert.match(panel,new RegExp(label));
  assert.doesNotMatch(panel,/name="permission_(edit|delete)"|সদস্য সম্পাদনা|স্থায়ীভাবে মুছা/);
  assert.match(panel,/permission-batch-form[\s\S]*সংরক্ষণ করুন/);
  const desk=collectionDeskPage('2026-12-15',{display_name:'অফিসার',has_photo:false,total:'0',rows:[],officers:[],unassigned:154},{role:'credit_officer',canCollect:true,sharedPc:false},'7',{today:'2026-12-15',officer:'',term:'',device:'mobile',notice:''});
  assert.match(desk,/১৫৪ জন সদস্য বরাদ্দ হয়নি[\s\S]*আদায় এন্ট্রি খুলবে না[\s\S]*অ্যাডমিনকে সদস্য বরাদ্দ করতে বলুন/);
  assert.doesNotMatch(desk,/quick-assignment/,'credit officer must not get the admin-only assignment link');
  assert.equal((desk.match(/১৫৪ জন সদস্য বরাদ্দ হয়নি/g) || []).length,1);
  assert.doesNotMatch(desk,/<table class="directory-table collection-desk-table">/);
  const filteredDesk=collectionDeskPage('2026-12-14',{total:'0',rows:[],officers:[],unassigned:154},
    {role:'credit_officer',canCollect:true},'7',{today:'2026-12-15',term:'missing',device:'mobile'});
  assert.match(filteredDesk,/এই খোঁজে কোনো সদস্য পাওয়া যায়নি।/);
  assert.match(filteredDesk,/href="\/collection\?day=2026-12-14">খোঁজ মুছুন/);
  assert.doesNotMatch(filteredDesk,/১৫৪ জন সদস্য বরাদ্দ হয়নি/);
  const memberForm=collectionPage({id:'11',assignment_id:'21',full_name:'পরীক্ষার সদস্য',member_number:'TEST-1',installment_due:'500'});
  assert.equal((memberForm.match(/data-preset-amount="500"/g) || []).length,1);
  assert.doesNotMatch(memberForm,/>২ কিস্তি<\/button>/);
  const savedForm=collectionPage({id:'11',assignment_id:'21',full_name:'পরীক্ষার সদস্য',member_number:'TEST-1'},
    [],undefined,'রসিদ নম্বর ১।',false,'credit_officer','regular',{id:'1',amount:500});
  assert.match(savedForm,/collection-success[\s\S]*রসিদ প্রিন্ট[\s\S]*পরের সদস্য বাছুন/);
  assert.doesNotMatch(savedForm,/<form action="\/members\/collection\?|id="amount"/);
  assert.match(source,/member-profile-tabs[\s\S]*liquid|liquid-tabs,.directory-segments,.member-tabs,.member-profile-tabs/);
  assert.match(source,/officer-switch[\s\S]*Alt\+O/);
  assert.match(source,/touchend[\s\S]*clientY-touchY>64/);
});

test('live bug pass: alerts counts, calendar nav, login show/forgot, permission state, dashboard dedupe', async () => {
  const fs=await import('node:fs');
  const source=fs.readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
  const css=fs.readFileSync(new URL('../assets/app.css',import.meta.url),'utf8');
  assert.match(source,/data-alert-key/); assert.match(source,/\/office\/alert-counts/);
  assert.match(source,/vn-nav-open/);
  assert.match(source,/আগের মাস[\s\S]*পরের মাস/); assert.match(source,/invalidMonth/);
  assert.match(source,/password-toggle[\s\S]*পাসওয়ার্ড ভুলে গেছেন/);
  assert.match(source,/permission-draft-switch/); assert.match(source,/permission-batch-form/);
  assert.match(source,/এই তালিকায় জমা বাকি/);
  assert.match(source,/জন প্রস্তুত অফিসার \(পাসওয়ার্ড বদলানো\)/);
  assert.match(source,/enabled AND NOT password_change_required AND role='manager'/);
  // An officer disabled after collecting today keeps their row + total.
  assert.match(source,/s\.enabled OR d\.officer_id IS NOT NULL/);
  assert.doesNotMatch(source,/মোবাইল থেকে আদায় \(CO\)/);
  const panel=officerPanel({accounts:[{id:'9',email:'m@example.com',display_name:'ম্যানেজার',role:'manager',enabled:true,password_change_required:false,member_count:0,can_register_members:false,can_manage_assignments:false,can_collect_members:false,can_edit_members:false,can_delete_members:false,allow_desktop_collection:false,allow_mobile_collection:false,allow_photo_sync:false,supervising_manager_id:null}],settings:{mobile_photo_sync:false},edit:'9',accountId:'1',operator:{}});
  assert.doesNotMatch(panel,/মোবাইল লগইন QR<\/a>/);
  assert.match(css,/approval-officers\{flex:1 1 100%/);
  assert.match(css,/desktop-navigation\{position:sticky;top:4\.25rem;max-height/);
  assert.match(css,/profile-member-qr img\{width:5rem/);
  assert.match(css,/assignment-row\.is-disabled/);
  assert.match(css,/#permission-editor[^{]*\{scroll-margin-top/);
});

test('desktop sidebar exposes expenses only to admin and manager', () => {
  for (const role of ['admin','manager','credit_officer']) {
    const html = simpleNavigation(role,'members');
    assert.equal((html.match(/class="simple-nav-item"/g)||[]).length, role==='credit_officer'?6:8);
    assert.equal(html.includes('data-simple="expenses"'),role!=='credit_officer');
    assert.match(html, /ড্যাশবোর্ড[\s\S]*সদস্য[\s\S]*আদায়[\s\S]*ঋণ/);
    assert.match(html, /data-simple="members"[^>]*aria-current="page"/);
  }
});

test('simple login options, no PIN, 5-6 digit password accepted', () => {
  const src = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /PIN দিয়ে লগইন|pin-login|\/pin\/set|\/office\/switch/);
  assert.match(src, /অফিসের ইমেইল[\s\S]*password-toggle[\s\S]*এই পিসিতে মনে রাখুন[\s\S]*লগইন করুন[\s\S]*পাসওয়ার্ড ভুলে গেছেন/);
  assert.match(src, /৫-৬ অঙ্কের পাসওয়ার্ড হলেও চলবে/);
});

test('brief fixes: emergency column, allocation tick, denial reasons, tab counts, aday figures', async () => {
  const daily = dailyReportPage('2026-12-15', {
    total:'3187.50', count:'3', mobile_total:'0', desktop_total:'3187.50', members_count:'3', pending_count:'0', closed:false,
    officers:[{email:'রহিম',role:'credit_officer',member_count:4,total:'3187.50',mobile_total:'0',desktop_total:'3187.50',
      savings_total:'2400',installment_total:'700',emergency_total:'87.50',pending_count:'0'}],
    receipts:[],
  }, 'admin');
  assert.match(daily, /সঞ্চয় জমা \(৳\)[\s\S]*কিস্তি আদায় \(৳\)[\s\S]*আপৎকালীন তহবিল \(৳\)/);
  assert.match(daily, /৳২,৪০০[\s\S]*৳৭০০[\s\S]*৳৮৭\.৫/);

  const page = collectionPage({id:'1',full_name:'করিম',member_number:'১',assignment_id:'2',installment_due:'500',
    arrears_count:2,loan_remaining:'4900',savings_balance:'1400'}, []);
  assert.match(page, /বকেয়া কিস্তি[\s\S]*২ কিস্তি[\s\S]*ঋণ বাকি[\s\S]*৳৪,৯০০[\s\S]*সঞ্চয়[\s\S]*৳১,৪০০/);
  assert.match(page, /name="allocation_confirmed" value="1"/);
  assert.match(page, /এক রসিদে সর্বোচ্চ একটি পূর্ণ কিস্তি কাটবে[\s\S]*কিস্তির চেয়ে কম জমা দিলে পুরো টাকাই সঞ্চয়ে/);

  const desk = collectionDeskPage('2026-12-15', {
    display_name:'অফিসার',has_photo:false,total:'0',unassigned:0,
    officers:[{id:'7',role:'credit_officer',display_name:'অফিসার',members:1}],
    rows:[{id:'11',assignment_id:'21',officer_id:'7',officer_role:'credit_officer',officer_name:'অফিসার',
      full_name:'করিম',member_number:'১',has_photo:false,loan_cycles:1,due:{number:3,count:8,amount:'500'},
      receipt_id:null,entry_source:null,installment_total:'0',savings_total:'0',eligible:true,receipt_cycle:null,
      arrears_count:2,loan_remaining:'4900',savings_balance:'1400'}],
  }, {role:'credit_officer',canCollect:true,sharedPc:false}, '7',
  {today:'2026-12-15',officer:'',term:'',device:'desktop',notice:''});
  assert.match(desk, /name="allocation_confirmed" value="1" required/);
  assert.match(desk, /বকেয়া ২ কিস্তি · ঋণ বাকি ৳৪,৯০০ · সঞ্চয় ৳১,৪০০/);

  assert.match(collectionDenialMessage({member_exists:true,member_status:'active',current_assignment_id:'9',
    assignment_id:'9',current_officer_id:'8',actor_id:'7',actor_role:'credit_officer'}),
    /অন্য অফিসারের দায়িত্বে/);
  assert.match(collectionDenialMessage({member_exists:true,member_status:'active',current_assignment_id:'9',
    assignment_id:'9',current_officer_id:'8',actor_id:'7',actor_role:'manager',shared_pc_mode:false,can_collect_members:true}),
    /মাল্টি-অফিসার মোড বন্ধ/);
  assert.match(collectionDenialMessage({member_exists:true,member_status:'active',current_assignment_id:null}),
    /বরাদ্দ হয়নি/);

  const directory = renderMemberDirectory([], {role:'credit_officer',canRegister:false,canAssign:false,canCollect:true,canEdit:false,sharedPc:false},
    {page:1,filters:{},officers:[],operator:{},accountId:'7',qrReady:false,
     tabCounts:{all:154,regular:132,overdue:12,no_loan:10,incomplete:9}});
  assert.match(directory, />সব<\/a>[\s\S]*>নিয়মিত<\/a>[\s\S]*>বকেয়া<\/a>[\s\S]*অসম্পূর্ণ <span class="tab-count">৯<\/span>/);
  assert.match(directory, /href="\/members\?incomplete=1"/);

  assert.equal(collectionChangeNote(1250,1000), 'গতকালের চেয়ে +২৫%');
  assert.equal(collectionChangeNote(500,0), 'গতকাল আদায় ছিল না');
  assert.equal(monthlyChart([{month:'2026-12-01',total:0}]), null);
  assert.deepEqual(monthlyChart([{month:'2026-12-01',total:5}]).points, [5]);

  const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(source, /purpose=\\'fund\\'\),0\) AS fund_bdt/);
  assert.match(source, /sum\(sc\.fund_bdt\),0\)::text AS emergency_total/);
  assert.match(source, /allocationConfirmationNeeded\(memberId, amount\)/);
  assert.match(source, /if\(!allocationConfirmed\(fields\)\)return send\(response,400/);
  assert.match(source, /checkbox\.name = 'allocation_confirmed'/);
  assert.match(source, /count\(\*\) FILTER \(WHERE state\.loan_state='overdue'\)/);
  assert.doesNotMatch(source, /PIN দিয়ে লগইন|pin-login/);
});

test('report correctness: pending and unknown source reconcile, fund split, locked cashbook day', () => {
  // Officer total 1000 = mobile 400 + desktop 400 + unknown 200
  //                      = savings 300 + installment 200 + fund 100 + pending 400.
  const officer={email:'রহিম',role:'credit_officer',count:'4',member_count:4,total:'1000',mobile_total:'400',
    desktop_total:'400',unknown_total:'200',savings_total:'300',installment_total:'200',
    emergency_total:'100',pending_total:'400',pending_count:'1'};
  assert.equal(400+400+200,Number(officer.total));
  assert.equal(300+200+100+400,Number(officer.total));
  const daily=dailyReportPage('2026-12-15',{
    total:'1000',count:'4',mobile_total:'400',desktop_total:'400',unknown_total:'200',
    members_count:'4',pending_count:'1',pending_total:'400',closed:false,installment_total:'200',savings_total:'300',emergency_total:'100',
    officers:[officer],
    receipts:[{receipt:'9',full_name:'করিম',member_number:'১',amount:'400',time:'10:00',entered_by:'ম্যানেজার'}],
  },'admin');
  assert.match(daily,/<tfoot><tr><th scope="row">মোট<\/th><td>৪<\/td>.*৳২০০.*৳৩০০.*৳১০০.*৳৪০০.*৳১,০০০/);
  assert.match(daily,/মাধ্যম জানা নেই \(৳\)[\s\S]*পোস্ট বাকি \(৳\)/);
  assert.match(daily,/data-label="মাধ্যম জানা নেই \(৳\)">৳২০০/);
  assert.match(daily,/data-label="পোস্ট বাকি \(৳\)">৳৪০০/);
  assert.match(daily,/মোবাইল \+ ডেস্কটপ \+ মাধ্যম জানা নেই = মোট আদায়/);
  assert.match(daily,/সঞ্চয় \+ কিস্তি \+ আপৎকালীন তহবিল \+ পোস্ট বাকি = মোট আদায়/);
  assert.match(daily,/বরাদ্দপ্রাপ্ত অফিসারের নামে ধরা হয়েছে[\s\S]*এন্ট্রি:/);
  assert.match(daily,/১টি রসিদ বাকি · ৳৪০০/);

  // Fund-only receipt: the desk split must show the fund, not 0/0.
  const desk=collectionDeskPage('2026-12-15',{
    display_name:'অফিসার',has_photo:false,total:'500',unassigned:0,
    officers:[{id:'7',role:'credit_officer',display_name:'অফিসার',members:1}],
    rows:[{id:'11',assignment_id:'21',officer_id:'7',officer_role:'credit_officer',officer_name:'অফিসার',
      full_name:'করিম',member_number:'১',has_photo:false,loan_cycles:1,due:null,
      receipt_id:'99',entry_source:'desktop',installment_total:'0',savings_total:'0',fund_total:'500',
      eligible:true,receipt_cycle:1,arrears_count:0,loan_remaining:'0',savings_balance:'0'}],
  },{role:'credit_officer',canCollect:true,sharedPc:false},'7',
  {today:'2026-12-15',officer:'',term:'',device:'desktop',notice:''});
  assert.match(desk,/কিস্তি <output data-collection-part="installment"[^>]*>৳০<\/output>/);
  assert.match(desk,/সঞ্চয় <output data-collection-part="savings"[^>]*>৳০<\/output>/);
  assert.match(desk,/আপৎকালীন তহবিল <output data-collection-part="fund"[^>]*>৳৫০০<\/output>/);

  // A day locked by a later closing says closed (like the daily report),
  // but the counted-cash seal stays exclusive to that day's own closing.
  const locked=cashbookPage('2026-12-14',{opening:'200.00',received:'1500.00',paid:'700.00',
    closing:'1000.00',counted:null,latest_closed:'2026-12-15',accounts:[],recent:[],more:false,
    debit:'1500.00',credit:'1500.00'},'admin');
  assert.match(locked,/scale-later[^>]*>পরের দিনে বন্ধ</);
  assert.match(locked,/পরের দিনের সমাপনীতে এই দিনও বন্ধ হয়ে গেছে/);
  assert.doesNotMatch(locked,/দিন বন্ধ হয়নি/);
  assert.doesNotMatch(locked,/মিলেছে ✓/);

  const source=readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
  assert.match(source,/AS unknown_total/);
  assert.match(source,/sum\(sc\.amount_bdt-sc\.savings_bdt-sc\.installment_bdt-sc\.fund_bdt\) FILTER \(WHERE sc\.is_pending\),0\)::text AS pending_total/);
  assert.match(source,/'pending_total', coalesce\(sum\(amount_bdt-savings_bdt-installment_bdt-fund_bdt\) FILTER \(WHERE is_pending\)/);
  assert.match(source,/purpose=\\'fund\\' THEN p\.amount_bdt END,0\) AS fund/);
  assert.match(source,/sum\(fund\) AS fund_total/);
});

test('officer account actions, temporary notice, sidebar card and closing anchor', () => {
  const account={id:'9',email:'m@example.com',display_name:'ম্যানেজার',role:'manager',enabled:true,
    password_change_required:false,member_count:0,can_register_members:false,can_manage_assignments:false,
    can_collect_members:false,can_edit_members:false,can_delete_members:false,allow_desktop_collection:false,
    allow_mobile_collection:false,allow_photo_sync:false,supervising_manager_id:null};
  const panel=officerPanel({accounts:[account],settings:{mobile_photo_sync:false},manage:'9',accountId:'1',operator:{},
    temporaryNotice:{kind:'reset',id:'9',email:'m@example.com',password:'TempPass123'}});
  // Enabled officer: reset + disable forms, each behind a confirm checkbox.
  assert.match(panel,/name="account_action" value="reset_password"/);
  assert.match(panel,/name="account_action" value="disable"/);
  assert.match(panel,/name="account_target" value="9"/);
  assert.equal((panel.match(/name="confirm" value="yes" required/g)||[]).length,2);
  // The issued temporary password is shown with a clear/acknowledge action.
  assert.match(panel,/id="temporary-password-panel"[\s\S]*value="TempPass123"/);
  assert.match(panel,/name="account_action" value="clear_temporary"/);
  // Sidebar card no longer shares the officer-switch card class.
  assert.match(panel,/class="sidebar-officer-card"/);
  assert.doesNotMatch(panel,/class="officer-card"/);

  const disabled=officerPanel({accounts:[{...account,enabled:false}],settings:{},manage:'9',accountId:'1',operator:{}});
  assert.match(disabled,/name="account_action" value="enable"/);
  assert.doesNotMatch(disabled,/value="reset_password"/);
  assert.match(disabled,/নিষ্ক্রিয়/);

  // Error rendering keeps the real officer rows instead of the empty state.
  const errored=officerPanel({accounts:[account],settings:{},accountId:'1',operator:{},error:'কাজটি হয়নি।'});
  assert.match(errored,/কাজটি হয়নি।[\s\S]*m@example\.com/);
  assert.doesNotMatch(errored,/এখনও কর্মকর্তা যুক্ত হয়নি/);

  const css=readFileSync(new URL('../assets/app.css',import.meta.url),'utf8');
  assert.equal((css.match(/^\.officer-card\{/gm)||[]).length,1,'switch card keeps the only .officer-card rule');
  assert.match(css,/^\.sidebar-officer-card\{margin-top:auto/m);
  assert.doesNotMatch(css,/\.officer-card-avatar|\.officer-card-switch/);

  const source=readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
  // Closing focus button anchor resolves to a real element, exactly once.
  assert.equal(closingModuleFocus({todayClosed:true}).href,'#closing-periods');
  assert.equal((source.match(/id="closing-periods"/g)||[]).length,1);
  // Reset/disable/enable write audit events and revoke live sessions; the
  // admin can never target their own account.
  for (const event of ['officer_password_reset','officer_disabled','officer_enabled']) assert.match(source,new RegExp(event));
  assert.match(source,/DELETE FROM vidyanidhi\.staff_sessions WHERE staff_id IN \(SELECT id FROM updated\)/);
  assert.match(source,/target===session\.accountId/);
  assert.match(source,/s\.id<>.*session\.accountId/);
  // Failed officer POSTs render the loaded panel, never a bare empty panel.
  assert.doesNotMatch(source,/officerPanel\(\{error:/);
  assert.doesNotMatch(source,/officerPanel\(\)/);
  // Temporary passwords survive the POST redirect via session state.
  assert.match(source,/session\.pendingTemporary=\{kind:'reset'/);
  assert.match(source,/session\.pendingTemporary=\{kind:'created'/);
  const migration=readFileSync(new URL('../db/migrations/062_officer_account_audit.sql',import.meta.url),'utf8');
  for (const event of ['officer_password_reset','officer_disabled','officer_enabled']) assert.match(migration,new RegExp(event));
});

test('permission switch shows stored value, QR photo survives failed save, dead links fixed', async () => {
  // Stored ON + master OFF: the draft switch still starts checked and can
  // be turned off before the entire permission form is saved.
  const account={id:'9',email:'m@example.com',display_name:'ম্যানেজার',role:'manager',enabled:true,
    password_change_required:false,member_count:0,can_register_members:false,can_manage_assignments:false,
    can_collect_members:false,can_edit_members:false,can_delete_members:false,allow_desktop_collection:true,
    allow_mobile_collection:true,allow_photo_sync:true,grants:['collection.mobile'],supervising_manager_id:null};
  const panel=officerPanel({accounts:[account],settings:{mobile_photo_sync:false},edit:'9',accountId:'1',operator:{}});
  for (const kind of ['desktop','collection.mobile','photo']) {
    assert.match(panel,new RegExp('name="previous_'+kind+'" value="1"'));
    assert.match(panel,new RegExp('name="permission_'+kind+'" value="1" role="switch"[^>]* checked'),kind+' stored permission must start checked');
  }
  assert.match(panel,/class="permission-batch-form"/);
  assert.match(panel,/class="permission-save" type="submit">সংরক্ষণ করুন/);
  assert.match(panel,/মাস্টার সুইচ বন্ধ — মাস্টার চালু না হলে এন্ট্রি কার্যকর হবে না/);
  assert.match(panel,/অফিসের QR সিঙ্ক মাস্টার সুইচ বন্ধ/);
  // Topbar search cannot be submitted empty.
  assert.match(panel,/class="topbar-search"[^>]*><span aria-hidden="true">⌕<\/span><input name="q" type="search" maxlength="100" required/);

  // Photo controls live with the member workflow, not in global navigation.
  for (const role of ['admin','manager','credit_officer']) {
    assert.doesNotMatch(simpleNavigation(role,'members'),/href="\/members\/nid"/);
    assert.doesNotMatch(mobileWorkspaceNavigation(role,'members'),/href="\/members\/nid"/);
  }

  // Collection desk: only admin gets the quick-assignment link.
  const deskArgs=['2026-12-15',{display_name:'অফিসার',has_photo:false,total:'0',rows:[],officers:[],unassigned:3}];
  const officerDesk=collectionDeskPage(...deskArgs,{role:'credit_officer',canCollect:true,sharedPc:false},'7',
    {today:'2026-12-15',officer:'',term:'',device:'mobile',notice:''});
  assert.doesNotMatch(officerDesk,/quick-assignment/);
  assert.match(officerDesk,/অ্যাডমিনকে সদস্য বরাদ্দ করতে বলুন/);
  const adminDesk=collectionDeskPage(...deskArgs,{role:'admin',canCollect:false,sharedPc:false},'1',
    {today:'2026-12-15',officer:'',term:'',device:'desktop',notice:''});
  assert.match(adminDesk,/href="\/members\/quick-assignment"/);

  // Photo transfers are database rows keyed by hash, never process
  // memory: peek/consume/start are async DB operations (their behaviour
  // against a real database is covered by photo-transfer-db.test.mjs).
  assert.equal(startPhotoTransfer.constructor.name,'AsyncFunction');
  assert.equal(transferredPhoto.constructor.name,'AsyncFunction');
  assert.equal(consumeTransferredPhoto.constructor.name,'AsyncFunction');
  assert.equal(await startPhotoTransfer({accountId:'7'},'member','5'),'',
    'no staff-session hash, no transfer');
  assert.equal(await transferredPhoto({url:'/members/profile?id=5&transfer='+'a'.repeat(64)},
    {accountId:'7'},'member','5'),null,'peek without a session hash finds nothing');
  assert.equal(await consumeTransferredPhoto({url:'/members/profile?id=5&transfer=bad'},
    {accountId:'7',tokenHash:'b'.repeat(64)},'member','5'),false,'malformed key consumes nothing');

  const source=readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
  assert.doesNotMatch(source,/photoTransfers = new Map|photoTransfers\.get|photoTransfers\.delete/,
    'transfers must not live in process memory');
  assert.match(source,/randomBytes\(32\)\.toString\('hex'\)[\s\S]{0,600}photoTransferKeyHash/,
    'bearer key is 32 bytes and only its hash is stored');
  assert.match(source,/tokenHash:hash/, 'session carries its staff-session hash');
  assert.doesNotMatch(source,/startPhotoTransfer\(session,'nid','',true\)/,
    'GET renders never create a transfer');
  assert.match(source,/const update='UPDATE vidyanidhi\.photo_transfers SET '[\s\S]{0,1100}photo_bytes IS NULL/,
    'upload only replaces an empty photo slot');
  assert.match(source,/WITH uploaded AS \('\+update\+' RETURNING \*\), saved AS/,
    'member profile uploads and saves use one atomic SQL statement');
  assert.match(source,/least\(now\(\)\+interval '10 minutes',expires_at\+interval '5 minutes'\)/,
    'upload extends expiry by five minutes capped at ten');
  // QR start and every transfer request enforce the confirm-step scope.
  assert.match(source,/await photoTransferScope\(session,kind,id,access\)/);
  assert.match(source,/await photoTransferScope\(transfer\.session,transfer\.kind,transfer\.id,transferAccess\)/);
  assert.match(source,/async function photoTransferScope[\s\S]{0,2400}managedMember/);
  assert.doesNotMatch(source,/transferAccess\?\.photoSync[\s\S]{0,400}DELETE FROM vidyanidhi\.photo_transfers/,
    'permission failure must not destroy the uploaded photo');
  // Profile confirms claim+save atomically; NID consumes only after a
  // successful read and checks that the consume actually won.
  assert.equal((source.match(/claimTransferredPhoto\(request,session,'(officer|member)'/g)||[]).length,2);
  assert.match(source,/!\(await consumeTransferredPhoto\(request,session,'nid',''\)\)/);
  // Alt+O works off-dashboard via the sidebar switch link.
  assert.match(source,/topbar-officer-switch[\s\S]{0,200}officer-switch/);
  // Empty search explains itself instead of a blank page.
  assert.match(source,/সদস্যের নাম, নম্বর বা রসিদ নম্বর লিখে খুঁজুন/);

  const css=readFileSync(new URL('../assets/app.css',import.meta.url),'utf8');
  // Liquid pill: JS-sized to the tab box, light text on the dark pill.
  assert.match(css,/\.liquid-pill\{position:absolute;top:0;left:0;height:0;/);
  assert.doesNotMatch(css,/\.liquid-pill\{[^}]*height:calc\(100% - 8px\)/);
  assert.match(css,/\.liquid-tabs a\[aria-current\][^{]*\{color:#fff/);
});

test('permission audit gaps, required DB name, tesseract language pack', () => {
  const source=readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
  // Every permission-changing path writes a permission_changed audit row in
  // the same statement: staff switches, office settings, assignment scope,
  // supervising manager, and the legacy member/registration/collection forms.
  assert.ok((source.match(/\\?'permission_changed\\?'/g)||[]).length>=4,
    'office settings, scope and legacy branches must audit too');
  assert.match(source,/auditTarget='office:'\+kind/);
  assert.match(source,/':supervising_manager:' \+/);
  assert.match(source,/if\(fields.has\('member_permission_staff'\)\) return send\(response,403/);
  assert.match(source,/collection\?'collection':'register'/);
  // officer_switched was never emitted; the dead label is gone and unknown
  // historical event types fall back to their raw name instead of "undefined".
  assert.doesNotMatch(source,/officer_switched/);
  assert.match(source,/auditLabels\[row\.event_type\] \|\| row\.event_type/);

  // No silent default database: missing env is a clear startup error.
  const saved=process.env.VIDYANIDHI_DB_NAME;
  delete process.env.VIDYANIDHI_DB_NAME;
  try { assert.throws(()=>databaseName(),/VIDYANIDHI_DB_NAME/); }
  finally { if (saved!==undefined) process.env.VIDYANIDHI_DB_NAME=saved; }
  process.env.VIDYANIDHI_DB_NAME='vidyanidhi_test_x';
  try { assert.equal(databaseName(),'vidyanidhi_test_x'); }
  finally { if (saved===undefined) delete process.env.VIDYANIDHI_DB_NAME; else process.env.VIDYANIDHI_DB_NAME=saved; }
  assert.doesNotMatch(source,/VIDYANIDHI_DB_NAME \|\| 'vidyanidhi'/);

  // tesseract present but Bengali pack missing must surface as unavailable,
  // not as an empty form.
  assert.equal(tesseractUnavailable({code:'ENOENT'}),true);
  assert.equal(tesseractUnavailable({code:1,stderr:"Failed loading language 'ben'"}),true);
  assert.equal(tesseractUnavailable({code:1,stderr:"Tesseract couldn't load any languages!"}),true);
  assert.equal(tesseractUnavailable({code:1,stderr:'some other failure'}),false);
  assert.equal(tesseractUnavailable(null),false);

  // create-officer: one atomic statement (society check + insert + audit),
  // no separate society lookup to race against.
  const cli=readFileSync(new URL('../scripts/create-officer.mjs',import.meta.url),'utf8');
  assert.match(cli,/INSERT INTO vidyanidhi\.audit_events[\s\S]*'officer_created'[\s\S]*':cli'/);
  assert.match(cli,/HAVING count\(\*\) = 1[\s\S]*ON CONFLICT \(society_id, username\) DO NOTHING/);
  assert.doesNotMatch(cli,/SELECT min\(id\) FROM vidyanidhi\.societies HAVING count\(\*\) = 1;'/);
});

test('settlement profit cap, proposal page and maker-checker UI', () => {
  // FDR ৳1,00,000 at 10% held a full year caps at ৳10,000 — the audit's
  // ৳5,00,000 manual profit on that contract is far above the cap.
  assert.equal(settlementProfitCap([{amount:100000,days:365}],10),10000);
  assert.ok(500000>settlementProfitCap([{amount:100000,days:365}],10));
  // DPS tranches earn cap only for the days each installment was held.
  assert.equal(settlementProfitCap([{amount:1000,days:365},{amount:1000,days:0}],12),120);
  // Floor to paisa, never round up past the policy.
  assert.equal(settlementProfitCap([{amount:1000,days:1}],10),0.27);
  // 0% policy and early principal-only both cap profit at zero.
  assert.equal(settlementProfitCap([{amount:100000,days:365}],0),0);
  assert.equal(settlementProfitCap([{amount:100000,days:365}],10,{early:true,earlyMode:'principal_only'}),0);
  assert.equal(settlementProfitCap([{amount:100000,days:365}],10,{early:true,earlyMode:'manual'}),10000);

  const row={kind:'fdr',reference:'FDR-1',opened_on:'2025-01-01',matures_on:'2020-01-01',
    full_name:'পরীক্ষার সদস্য',member_number:'M-1',principal:'100000',funded:true,
    current_contract:true,early_mode:'manual',early_note:'',annual_rate:'10',term_months:12,
    cap_amount:'10000',journal_id:null,profit:null,verified_reference:null,pending_proposal:null,last_rejection:null};
  const route='/reports/term-deposits/settlement?id=7';
  const propose=termDepositSettlementPage(row,'manager','5',route);
  assert.match(propose,/সর্বোচ্চ লাভ/);
  assert.match(propose,/১০,০০০/);
  assert.match(propose,/নিষ্পত্তির প্রস্তাব দিন/);
  assert.match(propose,/অন্য অ্যাডমিন বা ম্যানেজার অনুমোদন করলে/);
  assert.doesNotMatch(propose,/নগদ নিষ্পত্তি পোস্ট করুন/);

  const pending={...row,pending_proposal:{id:'9',profit:'9000',cap_amount:'10000',reference:'DOC-1',proposed_by:'5',proposer:'ম্যানেজার'}};
  const own=termDepositSettlementPage(pending,'manager','5',route);
  assert.match(own,/নিজের প্রস্তাব নিজে অনুমোদন করা যাবে না/);
  assert.doesNotMatch(own,/name="action" value="approve"/);
  const other=termDepositSettlementPage(pending,'admin','6',route);
  assert.match(other,/name="action" value="approve"/);
  assert.match(other,/name="action" value="reject"/);
  assert.match(other,/অনুমোদন না হওয়া পর্যন্ত খাতায় কোনো পোস্ট হবে না/);

  // Migration 064 enforces the same rules in the database and closes the
  // one-step posting bypass.
  const migration=readFileSync(new URL('../db/migrations/064_term_deposit_settlement_approval.sql',import.meta.url),'utf8');
  assert.match(migration,/profit<=cap_amount/);
  assert.match(migration,/Profit exceeds the policy cap' USING ERRCODE='P0010'/);
  assert.match(migration,/proposed_by=p_actor[\s\S]*P0011/);
  assert.match(migration,/decided_by<>proposed_by/);
  assert.match(migration,/Settlement needs a proposal and a second approval' USING ERRCODE='P0013'/);
  for (const event of ['settlement_proposed','settlement_approved','settlement_rejected']) {
    assert.match(migration,new RegExp(event));
  }
  const source=readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
  assert.doesNotMatch(source,/post_term_deposit_settlement\(/);
  assert.match(source,/propose_term_deposit_settlement\(/);
  assert.match(source,/approve_term_deposit_settlement\(/);
  assert.match(source,/reject_term_deposit_settlement\(/);
  assert.match(source,/settlement_pending/);
});

test('review batch: bn format, login queue, officer panel, setup truth, release, NID, cashbook seal, QR progress', async () => {
  // Bengali money/date helpers (CSV/TSV and date inputs stay ISO elsewhere)
  assert.equal(bnTaka('12500.50'), '৳১২,৫০০.৫');
  assert.equal(bnTaka(0), '৳০');
  assert.equal(bnNum(154), '১৫৪');
  assert.match(bnDay('2026-12-16'), /১৬/);
  assert.doesNotMatch(bnDay('2026-12-16'), /2026/);
  assert.match(bnDateTime('2026-12-16 09:05'), /০৯:০৫/);
  assert.equal(bnDay('not-a-date'), 'not-a-date');

  // Three valid logins: the third waits in a small queue instead of 429
  assert.equal(await acquireCheckSlot(1000), true);
  assert.equal(await acquireCheckSlot(1000), true);
  let thirdResolved = false;
  const third = acquireCheckSlot(2000).then(value => { thirdResolved = value; return value; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(thirdResolved, false, 'third login waits for a slot');
  releaseCheckSlot();
  assert.equal(await third, true, 'queued login gets the freed slot');
  releaseCheckSlot(); releaseCheckSlot();
  // Queue timeout is bounded
  assert.equal(await acquireCheckSlot(1000), true);
  assert.equal(await acquireCheckSlot(1000), true);
  assert.equal(await acquireCheckSlot(40), false);
  releaseCheckSlot(); releaseCheckSlot();

  // Officer switch panel: manager and credit officer only
  const roster = [
    {id:'1',name:'অ্যাডমিন এক',email:'admin@example.com',role:'admin',has_photo:false},
    {id:'9',name:'ম্যানেজার দুই',email:'manager@example.com',role:'manager',has_photo:false},
    {id:'7',name:'অফিসার দুই',email:'officer@example.com',role:'credit_officer',has_photo:true},
  ];
  const panel = officerSwitchPanel(roster, '7', true);
  assert.doesNotMatch(panel, /অ্যাডমিন এক|admin@example\.com/);
  assert.doesNotMatch(mobileWorkspaceNavigation('admin','admin-dashboard'), /mobile-officer-switch/);
  assert.match(panel, /এখন সক্রিয়/);
  assert.match(panel, /aria-current="true"/);
  assert.match(panel, /action="\/logout\?next_email=manager%40example\.com"/);
  assert.match(panel, /\/admin\/officer\/photo\?id=7/);
  const sharedOff = officerSwitchPanel(roster, '7', false);
  assert.doesNotMatch(sharedOff, /officer@example\.com/);
  assert.match(sharedOff, /১টি পিসি মোড চালু/);
  assert.match(loginPage('', '', '', 'officer@example.com'), /value="officer@example\.com"/);

  // Setup checklist cannot claim false done
  const base = {unnamed:0,unassigned:0,incomplete:0,opening_posted:true,dps_policy:true,fdr_policy:true,holidays:3};
  const data = {managers:1,credit_officers:1,active_members:10};
  assert.equal(setupSequence(base, data).done, 6);
  assert.equal(setupSequence({...base,temporary_officers:1}, data).steps[0].done, false);
  assert.equal(setupSequence({...base,assigned_unready:2}, data).steps[1].done, false);
  assert.equal(setupSequence({...base,holidays:0}, data).steps[5].done, false);

  // Assignment release option appears only with a current officer
  const member = {id:'5',full_name:'করিম',member_number:'১',current_officer_id:'7',current_officer_email:'officer@example.com'};
  assert.match(assignmentPage(member, [], '', 'admin', []), /value="release">বরাদ্দ তুলে নিন/);
  assert.doesNotMatch(assignmentPage({...member,current_officer_id:null,current_officer_email:null}, [], '', 'admin', []), /value="release"/);
  const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(source, /officerId === 'release' \? null : officerId/);

  // NID missing counts on the profile page
  const full = {birth_on:'1990-01-01',joined_on:'2020-01-01',current_address:'ক',permanent_address:'ক',
    mobile:'01',nominee_name:'খ',nominee_relationship:'ভাই',nominee_mobile:'01'};
  assert.deepEqual(memberMissingGroups({...full,nid_suffix:null,has_nid_document:false}), []); // NID optional (owner rule)
  assert.deepEqual(memberMissingGroups({...full,nid_suffix:'1234',has_nid_document:false}), []);
  assert.deepEqual(memberMissingGroups({...full,nid_suffix:null,has_nid_document:true}), []);

  // Cashbook seal only when counted equals closing; future is neutral
  const report = {opening:'0.00',received:'1000.00',paid:'0.00',closing:'1000.00',accounts:[],recent:[],more:false,debit:'1000.00',credit:'1000.00'};
  assert.match(cashbookPage('2026-12-15', {...report,counted:'1000.00'}, 'admin'), /মিলেছে ✓[\s\S]*পার্থক্য ৳০/);
  const mismatch = cashbookPage('2026-12-15', {...report,counted:'900.00'}, 'admin', '', '900');
  assert.match(mismatch, /মেলেনি[\s\S]*পার্থক্য ৳১০০/);
  assert.match(mismatch, /--tilt:-0.80deg/);
  assert.match(cashbookPage('2026-12-15', {...report,counted:null,pending:0}, 'admin', 'পার্থক্য ৳১০০', '900'),
    /id="counted-cash"[^>]*value="900"/);
  const future = cashbookPage('2999-01-01', {...report,counted:null}, 'admin');
  assert.match(future, /scale-future[^>]*>ভবিষ্যতের তারিখ</);
  assert.doesNotMatch(future, /মিলেছে ✓/);
  const css = readFileSync(new URL('../assets/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.balance-scale \.scale-beam\{animation:none/);
  assert.match(css, /liquid-tabs:has\(\.liquid-pill\)/);
  assert.match(css, /min-width:721px\) and \(max-width:900px/);
  assert.match(css, /\.qr-progress i\{width:0\}/);
  assert.doesNotMatch(css, /\.qr-progress i\{[^}]*width:68%/);

  // QR honest progress + upload extends expiry
  assert.equal(photoTransferProgress({kind:'member',phoneSeen:false}), 0);
  assert.equal(photoTransferProgress({kind:'member',phoneSeen:true}), 50);
  assert.equal(photoTransferProgress({kind:'member',phoneSeen:true,photo:Buffer.alloc(1)}), 100);
  assert.equal(photoTransferProgress({kind:'nid',phoneSeen:true,photo:Buffer.alloc(1)}), 67);
  assert.equal(photoTransferProgress({kind:'nid',phoneSeen:true,hasPhoto:true,hasBack:true}), 100);
  assert.equal(photoTransferProgress({kind:'member',phoneSeen:true,hasPhoto:true}), 100);

  // Security headers on every response kind
  assert.equal(securityHeaders['X-Frame-Options'], 'DENY');
  assert.match(securityHeaders['Strict-Transport-Security'], /max-age=/);
  assert.ok(securityHeaders['Referrer-Policy']);
  assert.match(securityHeaders['Permissions-Policy'], /camera=\(self\)/);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    for (const path of ['/healthz', '/assets/app.css', '/members', '/login?email=officer%40example.com']) {
      const response = await fetch(origin + path, {redirect:'manual'});
      assert.equal(response.headers.get('x-frame-options'), 'DENY', path);
      assert.ok(response.headers.get('strict-transport-security'), path);
      assert.ok(response.headers.get('referrer-policy'), path);
      assert.ok(response.headers.get('permissions-policy'), path);
      await response.arrayBuffer();
    }
    const login = await fetch(origin + '/login?email=officer%40example.com');
    assert.match(await login.text(), /value="officer@example\.com"/);
    const lock = await fetch(origin + '/office/lock', {method:'POST', headers:{origin}});
    assert.equal(lock.status, 401);
    await lock.arrayBuffer();
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('review batch: multipart photo picks non-empty input and rejects wrong type', async () => {
  const { readProfilePhoto } = await import('../server.mjs');
  const boundary = '----testboundary';
  const jpeg = Buffer.concat([Buffer.from([255,216,255,224]), Buffer.from('synthetic'), Buffer.from([255,217])]);
  const part = (name, filename, body) => Buffer.concat([
    Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"; filename="' + filename + '"\r\nContent-Type: image/jpeg\r\n\r\n'),
    body, Buffer.from('\r\n')]);
  const request = body => ({
    headers: {'content-type': 'multipart/form-data; boundary=' + boundary},
    async *[Symbol.asyncIterator]() { yield body; },
  });
  // Camera empty, gallery filled (and vice versa) both work.
  const galleryOnly = Buffer.concat([part('photo','',Buffer.alloc(0)), part('photo','g.jpg',jpeg),
    Buffer.from('--' + boundary + '--\r\n')]);
  const picked = await readProfilePhoto(request(galleryOnly));
  assert.equal(picked.type, 'image/jpeg');
  assert.deepEqual(picked.photo, jpeg);
  // Wrong type is rejected, never stored.
  const text = Buffer.concat([part('photo','x.txt',Buffer.from('not an image')),
    Buffer.from('--' + boundary + '--\r\n')]);
  assert.equal((await readProfilePhoto(request(text))).status, 400);
  assert.equal((await readProfilePhoto(request(Buffer.alloc(0)))).status, 400);
});


test('motion guide M0 tokens, flyTo helper and tilt gate', async () => {
  const { readFile } = await import('node:fs/promises');
  const server = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  for (const token of ['--glass','--ease-emph','--ease-in','--t-xslow','--t-hero','--shadow-3','--glow-gold'])
    assert.ok(server.includes(token), token);
  assert.ok(server.includes('__vnFlyTo'));
  assert.ok(server.includes("matchMedia('(min-width: 1025px)')"));
  assert.ok(server.includes("setAttribute('aria-label', original)"));
});


test('UTF-8 encoding startup check and four concurrent check slots', async () => {
  const { assertUtf8Encoding, acquireCheckSlot, releaseCheckSlot } = await import('../server.mjs');
  assert.equal(assertUtf8Encoding('UTF8'), true);
  assert.throws(() => assertUtf8Encoding('SQL_ASCII'), /UTF8/);
  const work = async () => { const ok = await acquireCheckSlot(); await new Promise(r => setTimeout(r, 10)); if (ok) releaseCheckSlot(); return ok; };
  assert.deepEqual(await Promise.all([work(), work(), work(), work()]), [true, true, true, true]);
});

test('M3 profile ring uses real paid/total, savings stays a number, tab VT scoped', () => {
  const ring = profileRingPanel({paidInstallments:3,totalInstallments:12,savingsLabel:'৳১,০০০'});
  assert.match(ring, /aria-label="কিস্তি ৩\/১২ পরিশোধিত। মোট সঞ্চয় ৳১,০০০"/);
  assert.match(ring, /<figcaption>কিস্তি ৩\/১২ পরিশোধিত<\/figcaption>/);
  assert.match(ring, /stroke-dasharray="53\.41 213\.63"/);
  assert.doesNotMatch(ring, /%/);
  const none = profileRingPanel({paidInstallments:0,totalInstallments:0,savingsLabel:'৳৫০০'});
  assert.match(none, /চলমান ঋণের কিস্তি নেই/);
  assert.doesNotMatch(none, /profile-ring-value/);
  const css = readFileSync(new URL('../assets/app.css', import.meta.url), 'utf8');
  assert.match(css, /@view-transition\{navigation:auto\}/);
  assert.match(css, /\[data-vt="member-tabs"\] a\[aria-current\]\{view-transition-name:member-tab-pill\}/);
  assert.match(css, /\[data-vt="member-profile-tabs"\] a\[aria-current\]\{view-transition-name:member-profile-tab-pill\}/);
  assert.match(css, /::view-transition-old\(root\),::view-transition-new\(root\)\{animation:none!important\}/);
  assert.match(css, /profile-ring-fill 700ms/);
});

test('M1 login error sits under the password field with aria-describedby', () => {
  const html = loginPage('ইমেইল বা পাসওয়ার্ড মেলেনি।', '', '', 'officer@example.com');
  assert.match(html, /id="password"[^>]*aria-invalid="true" aria-describedby="password-error"/);
  const fieldAt = html.indexOf('class="password-field"');
  const errorAt = html.indexOf('id="password-error"');
  const hintAt = html.indexOf('class="password-hint"');
  assert.ok(fieldAt < errorAt && errorAt < hintAt, 'error must be under the password field');
  assert.match(html, /value="officer@example\.com"/);
  assert.doesNotMatch(loginPage(), /password-error/);
});

test('loan/insurance note: form, chip, disbursement tick, admin panels', async () => {
  const source = await import('node:fs').then(fs => fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8'));
  const css = readFileSync(new URL('../assets/app.css', import.meta.url), 'utf8');
  // Form: cycle badge, disabled weekly/monthly, preview card, gold insurance.
  assert.match(source, /loan-cycle-badge/);
  assert.match(source, /নিয়ম ঠিক হয়নি/);
  assert.match(source, /data-loan-preview/);
  assert.match(source, /vn-gold-line/);
  assert.match(source, /আগের ঋণ এখনো শোধ হয়নি/);
  // Disbursement: insurance tick required, shield, fund option old loans only.
  assert.match(source, /name="insurance_cash" value="1" required/);
  assert.match(source, /vn-shield/);
  assert.match(source, /d\.insurance_collected_at IS NULL/);
  assert.match(source, /ঝুঁকি\/বীমা তহবিল/);
  // Chip mirrors live posting with arrears warning.
  assert.match(source, /chip-amber/);
  assert.match(source, /বকেয়া কিস্তি থেকেই যাবে/);
  assert.match(source, /পুরো কিস্তি ✓/);
  // Admin: five KPIs, approvals, live staff, timeline, no GPS claim.
  assert.match(source, /আজ বিতরণ/);
  assert.match(source, /লাইভ স্টাফ/);
  assert.match(source, /staff-timeline/);
  assert.match(css, /--vn-emerald:#13795b/);
  assert.match(css, /vn-pulse/);
  assert.match(css, /prefers-reduced-motion:reduce\)\{\.vn-gold-line/);
});

test('expense page: heads, journal preview, own-voucher and action rules', () => {
  const data = {cash:'4000',bank:'9000',pending_count:1,pending_total:'6000',posted_total:'5000',rows:[
    {id:'3',entry_day:'2026-12-18',account_code:'expense_5101_rent',payment_method:'cash',
     amount:'6000',note:'ডিসেম্বর ভাড়া',status:'pending',requested_by:'9',requester:'ম্যানেজার দুই',
     journal_id:null,reverses_id:null,reversal_reason:null,decision_note:null},
    {id:'2',entry_day:'2026-12-17',account_code:'expense_5103_electricity',payment_method:'bank',
     amount:'1200',note:'বিদ্যুৎ',status:'posted',requested_by:'9',requester:'ম্যানেজার দুই',
     journal_id:'44',reverses_id:null,reversal_reason:null,decision_note:null},
  ]};
  const own = expensePage(data,'manager','9',{today:'2026-12-18'});
  for (const head of ['৫১০১ অফিস ভাড়া','৫১০২ বেতন ও ভাতা','৫১০৩ বিদ্যুৎ বিল','৫১০৭ যাতায়াত/মেরামত','অন্যান্য খরচ'])
    assert.match(own, new RegExp(head));
  assert.match(own,/স্বয়ংক্রিয় \(EXP-…\)/);
  assert.match(own,/জার্নাল প্রাক্‌হিসাব/);
  assert.match(own,/ডেবিট = ক্রেডিট/);
  assert.match(own,/নিজের ভাউচার নিজে অনুমোদন করা যায় না/);
  assert.doesNotMatch(own,/value="approve"/);
  assert.match(own,/ডেবিট · ব্যাংক স্থিতি ৳১,২০০<br>ক্রেডিট · ৫১০৩ বিদ্যুৎ বিল ৳১,২০০/);
  assert.match(own,/বাতিল \(উল্টো এন্ট্রি\)/);
  const other = expensePage(data,'admin','1',{today:'2026-12-18'});
  assert.match(other,/অনুমোদন ও পোস্ট করুন/);
  assert.match(other,/নাকচের কারণ/);
  assert.match(other,/EXP-000003/);
});

test('officer collection bars are proportional on admin and manager dashboards', async () => {
  const officers = [
    {id:'7',role:'credit_officer',display_name:'অফিসার তিন',enabled:true,members:40,total:10000,pending:0},
    {id:'8',role:'credit_officer',display_name:'অফিসার চার',enabled:true,members:30,total:2500,pending:1},
  ];
  const admin = adminMasterPage('2026-12-18', {
    cash:2500,bank:12000,total:12500,active_members:70,members:70,members_collected:9,
    overdue:0,outstanding:0,loan_pending:0,second_pending:0,settlement_pending:0,expense_pending:1,
    member_changes:0,closing_pending:0,staff:3,managers:1,credit_officers:2,
    setup:{unnamed:0,unassigned:0,incomplete:0,opening_posted:true,dps_policy:true,fdr_policy:true,holidays:5},
    officers,mobile:5000,desktop:7500,total_savings:42000,active_loans:2,
    trend:[{day:'2026-12-18',total:12500}],monthly:[{month:'2026-12-01',total:12500}],
    approvals:[{kind:'expense',id:'3',title:'ভাউচার EXP-000003 · ভাড়া',amount:'6000',
      by_name:'ম্যানেজার দুই',at:'2026-12-18T10:00:00+06:00',href:'/reports/expenses'}],
  }, '1');
  assert.match(admin,/--bar:100%/);
  assert.match(admin,/--bar:25%/);
  assert.match(admin,/খরচ ভাউচার · ভাউচার EXP-000003/);
  const manager = officeDashboard('manager','2026-12-18',{
    display_name:'ম্যানেজার দুই',has_photo:false,active_members:70,collected_members:9,total:12500,
    savings_total:42000,active_loans:2,outstanding:9000,cash:2500,bank:12000,pending:0,
    new_members:0,loans:0,settlement_pending:0,expense_pending:1,arrears_count:0,unassigned:0,
    opening_posted:true,incomplete:0,recent:[],
    officers:officers.map(row=>({name:row.display_name,role:row.role,total:row.total,members:row.members})),
    weekly:[{day:'2026-12-18',amount:12500}],monthly:[{month:'2026-12-01',total:12500}],
  },'9','',true);
  assert.match(manager,/--bar:100%/);
  assert.match(manager,/--bar:25%/);
  assert.match(manager,/খরচ অনুমোদন/);
  const source = await import('node:fs').then(fs => fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8'));
  assert.doesNotMatch(source,/weeklyChart|admin-trend|desk-chart/);
});

test('new member form: five steps, officer dropdown only when assignable, JS-off complete', () => {
  const officers = [
    {id:'7',username:'officer@example.test',display_name:'অফিসার তিন',role:'credit_officer',password_change_required:false},
    {id:'9',username:'manager@example.test',display_name:'ম্যানেজার দুই',role:'manager',password_change_required:false},
    {id:'10',username:'temp@example.test',display_name:'',role:'credit_officer',password_change_required:true},
  ];
  const admin = memberPage([], '', true, '', 1, false, 'admin', true, false,
    new URLSearchParams(), false, false, false, '', '', officers);
  assert.equal((admin.match(/fieldset data-step/g) || []).length, 5);
  assert.match(admin,/data-stepped/);
  assert.match(admin,/আদায়ের অফিসার \(ঐচ্ছিক\)/);
  assert.match(admin,/অফিসার তিন · ক্রেডিট অফিসার|অফিসার তিন/);
  const assignSelect = admin.match(/<select id="member-officer-assign"[\s\S]*?<\/select>/)?.[0] || '';
  assert.match(assignSelect,/value="7"/);
  assert.doesNotMatch(assignSelect,/value="10"/,'temporary-password officer is not assignable');
  assert.match(admin,/href="\/members\/nid">QR দিয়ে শুরু করুন/);
  // JS-off: every field is in the plain HTML, submit included.
  for (const field of ['name="number"','name="current_address"','name="nominee_name"','name="officer_id"','সদস্য যোগ করুন'])
    assert.match(admin, new RegExp(field.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
  const managerNoAssign = memberPage([], '', true, '', 1, false, 'manager', false, false,
    new URLSearchParams(), false, false, false, '', '', officers);
  assert.doesNotMatch(managerNoAssign,/name="officer_id"/);
  assert.match(managerNoAssign,/বরাদ্দের অনুমতি আপনার নেই/);
});

test('shared PC carousel exposes keyboard controls only for managers and credit officers', () => {
  const roster = [
    {id:'1',name:'অ্যাডমিন এক',email:'admin@example.test',role:'admin',has_photo:false},
    {id:'9',name:'ম্যানেজার দুই',email:'manager@example.test',role:'manager',has_photo:false},
    {id:'7',name:'অফিসার তিন',email:'officer@example.test',role:'credit_officer',has_photo:false},
  ];
  const panel = officerSwitchPanel(roster, '9', true);
  assert.equal((panel.match(/data-switch-step/g) || []).length, 2);
  assert.match(panel,/officer-carousel officer-roster/);
  assert.doesNotMatch(panel,/admin@example\.test/);
});

test('loan schedule rows: cumulative rounding, closed days skipped, remaining falls to zero', () => {
  const {total, rows} = loanScheduleRows('10000', 112, '0.12', '2026-12-18', ['2026-12-19','2026-12-20']);
  assert.equal(total, 1120000n);
  assert.equal(rows.length, 112);
  assert.equal(rows[0].day, '2026-12-21', 'closed days skipped');
  assert.equal(rows.reduce((sum,row)=>sum+row.installment,0n), total);
  assert.equal(rows.at(-1).remaining, 0n);
  assert.ok(rows.every((row,i)=>i===0 || row.remaining < rows[i-1].remaining));
});

test('receipt amount in Bengali words', async () => {
  assert.equal(receiptAmountWords('500'), 'পাঁচ শত টাকা মাত্র');
  assert.equal(receiptAmountWords('1250.50'), 'এক হাজার দুই শত পঞ্চাশ টাকা পঞ্চাশ পয়সা মাত্র');
  assert.equal(receiptAmountWords('100000'), 'এক লক্ষ টাকা মাত্র');
  const source = await import('node:fs').then(fs => fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8'));
  assert.match(source,/কথায় <strong>' \+ escapeHtml\(receiptAmountWords\(data\.amount\)\)/);
  assert.match(source,/receipt-sign[\s\S]{0,200}সদস্যের স্বাক্ষর/);
});

test('audit filters: actor, event and date range beside the member filter', async () => {
  const source = await import('node:fs').then(fs => fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8'));
  assert.match(source,/name="actor"/);
  assert.match(source,/name="event"/);
  assert.match(source,/name="from"/);
  assert.match(source,/name="to"/);
  assert.match(source,/member_status_changed','member_deleted'/,'member filter kept');
  assert.match(source,/expense_approved:'খরচ অনুমোদন'/);
  assert.match(source,/fromDay>toDay/);
});


test('member directory hides collection entry for unassigned members in shared PC mode', () => {
  const row={id:'11',full_name:'পরীক্ষার সদস্য',member_number:'TEST-1',total_count:1,status:'active',
    loan_state:'no_loan',savings_balance:'0',loan_cycles:0,officer_id:null};
  const access={role:'manager',canRegister:true,canAssign:true,canCollect:true,sharedPc:true};
  const options={page:1,filters:{},officers:[],operator:{},accountId:'9',qrReady:false};
  const unassigned=renderMemberDirectory([row],access,options);
  assert.doesNotMatch(unassigned,/data-collect-href="\/members\/collection\?id=11"/);
  const assigned=renderMemberDirectory([{...row,officer_id:'7'}],access,options);
  assert.match(assigned,/data-collect-href="\/members\/collection\?id=11"/);
});

test('More sheet never repeats a dock link, and every link appears once', () => {
  for (const role of ['admin','manager','credit_officer']) {
    const html = mobileWorkspaceNavigation(role,'savings');
    const [dock, sheet] = html.split('<details class="mobile-more"');
    const dockHrefs = [...dock.matchAll(/class="mobile-tab" href="([^"]+)"/g)].map(m=>m[1]);
    const sheetHrefs = [...sheet.matchAll(/href="([^"]+)"/g)].map(m=>m[1]);
    assert.ok(dockHrefs.length >= 3, role+' dock has tabs');
    for (const href of dockHrefs) assert.equal(sheetHrefs.includes(href), false, role+': '+href+' is already on the dock');
    assert.equal(new Set(sheetHrefs).size, sheetHrefs.length, role+': no duplicate link in More');
    assert.doesNotMatch(sheet, /<details class="nav-group[^>]*><summary>[\s\S]*?<\/summary><div><\/div>/, role+': no empty group');
  }
});

test('pending queues select the same destination on desktop and mobile', () => {
  const daily = dailyReportPage('2026-12-15',{total:0,count:0,receipts:[]},'admin','',true,1);
  const loans = loanDirectory([],{pending:2,approved:3,max_cycle:2,has_photo:false,display_name:'Test'},[],'manager','1',{pending:'1'},1);
  for (const [html,key,url] of [[daily,'alert-pending','/reports/daily?pending=1'],[loans,'alert-loans','/loans?pending=1']]) {
    assert.ok(html.includes('data-simple="'+key+'" href="'+url+'" aria-current="page"'));
    assert.ok(html.includes('class="section-link" href="'+url+'" aria-current="page"'));
  }
});

test('registration stays in the member list, outside savings', () => {
  const render = filters => renderMemberDirectory([],{role:'admin',canRegister:true,canAssign:true,canCollect:true,sharedPc:true},{page:1,filters,officers:[],operator:{},accountId:'9',qrReady:false});
  assert.match(render({}), /member-add-action/);
  assert.doesNotMatch(render({view:'savings'}), /member-add-action/);
});

test('savings keeps filters and excludes registration, QR and destructive member actions', () => {
  for (const role of ['admin','manager','credit_officer']) {
    const render = filters => renderMemberDirectory([], {role,canRegister:role!=='credit_officer',photoSync:true},
      {page:1,filters,officers:[],operator:{},accountId:'9',qrReady:true}).split('class="directory-extra"')[1];
    assert.doesNotMatch(render({view:'savings'}), /members\/nid|members\/import|Factory Reset|directory-qr|QR সিঙ্ক|former=1/);
    assert.doesNotMatch(render({}), /পুরোনো অবস্থা/);
    if (role==='admin') {
      assert.match(render({}), /members\/nid[\s\S]*members\/import/);
      assert.doesNotMatch(render({}), /factory-reset|Factory Reset/);
      assert.match(render({}), /directory-qr/);
      assert.match(render({view:'savings'}), /unassigned=1/);
    }
  }
});

test('mobile shows secondary links without repeating dock section headings', () => {
  for (const role of ['admin','manager','credit_officer']) {
    const html = mobileWorkspaceNavigation(role,'savings');
    const [dock,more]=html.split('<details class="mobile-more"');
    for(const [,label] of more.matchAll(/class="section-label">([^<]+)/g)) {
      assert.ok(!dock.includes('</span>'+label+'</a>'));
    }
    const links = html => [...html.matchAll(/href="([^"]+)"/g)].map(m=>m[1]).sort();
    assert.deepEqual(links(html),links(sectionNavigation(role,'savings')));
  }
});

test('empty directories omit page links and zero-assignment cards without removing filter options', () => {
  const officers=[{role:'manager',id:'11',display_name:'Test Manager',member_count:'0'},
    {role:'credit_officer',id:'15',display_name:'',member_count:'1'}];
  const html=renderMemberDirectory([],{role:'admin'},{page:1,filters:{view:'savings'},officers,operator:{},accountId:'9'});
  assert.doesNotMatch(html,/aria-label="সদস্য তালিকার পৃষ্ঠা"/);
  assert.match(html,/<option value="11">Test Manager/);
  const stats=html.split('class="member-directory-stats"')[1].split('</details>')[0];
  assert.doesNotMatch(stats,/Test Manager/);
  assert.match(stats,/ক্রেডিট অফিসার #15/);
});

test('member extras keep one assignment entry in navigation, scoped counts and camera labels', () => {
  const render = (role,display_name,filters={}) => renderMemberDirectory([], {role,canRegister:true,canAssign:true,photoSync:true},
    {page:1,filters,officers:[],operator:{display_name},accountId:'9',qrReady:true,tabCounts:{unassigned:12}});
  const extra = html => html.split('class="directory-extra"')[1].split('</details></div>')[0];
  assert.doesNotMatch(extra(render('manager','রাম')), /quick-assignment/);
  assert.match(extra(render('admin','',{view:'savings'})), /বরাদ্দ হয়নি <span class="tab-count">১২/);
  assert.doesNotMatch(extra(render('manager','')), /unassigned=1/);
  assert.doesNotMatch(extra(render('admin','',{unassigned:'1'})), /বরাদ্দ ফিল্টার সরান/);
  assert.match(extra(render('admin','',{unassigned:'1',q:'abc'})), /বরাদ্দ ফিল্টার সরান/);
  assert.match(extra(render('manager','')), /photo-mobile-label">ক্যামেরায় NID তুলুন/);
  for (const name of ['', 'ক্রেডিট অফিসার']) assert.doesNotMatch(render('credit_officer',name), /ক্রেডিট অফিসার<\/strong><small>ক্রেডিট অফিসার/);
  assert.match(render('manager','রাম'), /রাম<\/strong><small>ম্যানেজার/);
});

test('unassigned members have no unrelated staff cards, duplicate clear link or empty action menu', () => {
  const row={id:'11',full_name:'নমুনা',member_number:'১১',total_count:1,status:'active',loan_state:'no_loan',savings_balance:'0',loan_cycles:0};
  const render=filters=>renderMemberDirectory([row],{role:'admin',canAssign:true,canCollect:true,sharedPc:true},
    {page:1,filters,officers:[{role:'manager',id:'2',display_name:'Officer Two',member_count:'1'}],operator:{},accountId:'9'});
  for(const filters of [{unassigned:'1'},{unassigned:'1',view:'savings'},{q:'নমুনা'},{loan:'regular'}]){
    const html=render(filters);
    assert.doesNotMatch(html.split('class="member-directory-stats"')[1].split('</details>')[0],/Officer Two/);
    assert.match(html,/সব ফিল্টার সরান/);
    assert.doesNotMatch(html,/বরাদ্দ ফিল্টার সরান|directory-action-menu|data-label="কাজ"|⋮/);
    assert.match(html,/href="\/members\/savings\?id=11"/);
    assert.match(html,/href="\/members\/profile\?id=11"/);
  }
});
