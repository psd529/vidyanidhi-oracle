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
    const additionalEmails=['manager@example.test','officer-1@example.test','officer-2@example.test'];
    for (const [index,email] of additionalEmails.entries()) {
      const role=index===0?'manager':'credit_officer';
      sql("INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required) SELECT id,'"+email+"','"+passwordHash+"','"+role+"',true,false FROM vidyanidhi.societies;");
    }
    const signInResults=await Promise.all(['session@example.test',...additionalEmails].map(email=>
      fetch(running.origin+'/login?next=%2Fmembers%3Fpage%3D2',{
        method:'POST',redirect:'manual',headers:{origin:running.origin,'content-type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({email,password}),
      })));
    assert.deepEqual(signInResults.map(result=>result.status),[303,303,303,303]);
    const [signIn]=signInResults;
    sql("DELETE FROM vidyanidhi.staff_login_history WHERE staff_id IN (SELECT id FROM vidyanidhi.staff_accounts WHERE username<>'session@example.test'); DELETE FROM vidyanidhi.staff_accounts WHERE username<>'session@example.test';");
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
    sql("INSERT INTO vidyanidhi.members(society_id,member_number,full_name,birth_on,joined_on,current_address,permanent_address,mobile,nominee_name,nominee_relationship,nominee_mobile) SELECT id,'SETUP-2','Complete member without NID','1990-01-01','2020-01-01','Current address','Permanent address','01700000000','Nominee','Spouse','01800000000' FROM vidyanidhi.societies;");
    const members=await fetch(running.origin+'/members?incomplete=1',{headers,redirect:'manual'});
    assert.equal(members.status,200);
    const incompleteHtml=await members.text();
    assert.match(incompleteHtml,/Setup test member/);
    assert.doesNotMatch(incompleteHtml,/Complete member without NID/);
    const dashboard=await fetch(running.origin+'/office/admin-dashboard',{headers,redirect:'manual'});
    assert.equal(dashboard.status,200);
    const dashboardHtml=await dashboard.text();
    assert.match(dashboardHtml,/অফিস সেটআপ/);
    assert.match(dashboardHtml,/১ জন অফিসারের নাম বাকি/);
    assert.match(dashboardHtml,/২ জন সদস্য বরাদ্দের অপেক্ষায়/);
    assert.match(dashboardHtml,/১ জন সদস্যের তথ্য বাকি/);
    assert.match(dashboardHtml,/প্রারম্ভিক স্থিতি যাচাই ও পোস্ট করুন/);
    if (!process.env.VIDYANIDHI_BENCHMARK) {
      const cashbook=await fetch(running.origin+'/reports/cashbook',{headers,redirect:'manual'});
      assert.equal(cashbook.status,200);
      assert.match(await cashbook.text(),/দিন বন্ধ করার আগে প্রারম্ভিক হিসাব যাচাই করুন/);
    }
    if (process.env.VIDYANIDHI_TEST_QR) {
      sql('UPDATE vidyanidhi.staff_accounts SET allow_photo_sync=true WHERE id='+account+'; UPDATE vidyanidhi.societies SET mobile_photo_sync=true;');
      const transfer=await fetch(running.origin+'/photo-transfer/start',{
        method:'POST',redirect:'manual',headers:{...headers,'content-type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({kind:'nid'}),
      });
      assert.equal(transfer.status,303);
      const path=transfer.headers.get('location');
      const key=new URL(path,running.origin).searchParams.get('key');
      const qr=await fetch(running.origin+'/photo-transfer/qr?key='+key,{headers});
      assert.equal(qr.status,200);
      assert.equal(qr.headers.get('content-type'),'image/png');
      assert.match(await (await fetch(running.origin+path,{headers})).text(),/id="qr-remaining"/);
      const phone=await fetch(running.origin+'/photo-transfer/phone?key='+key);
      assert.equal(phone.status,200);
      const form=await phone.text();
      assert.match(form,/ধাপ ১ \/ ২/);
      assert.match(form,/id="phone-preview"/);
      await stop(running.app);
      running=await start();
      const expiredTransfer=await fetch(running.origin+'/photo-transfer/status?key='+key,{headers:{...headers,origin:running.origin}});
      assert.equal(expiredTransfer.status,404);
    }
    const loggedOut=await fetch(running.origin+'/logout',{method:'POST',redirect:'manual',headers:{...headers,origin:running.origin}});
    assert.equal(loggedOut.status,303);
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.staff_sessions;'),'0');
    const expired=await fetch(running.origin+'/office/session?continue=1',{method:'POST',headers:{...headers,origin:running.origin}});
    assert.equal(expired.status,401);
  } finally { if (running.app.exitCode===null && running.app.signalCode===null) await stop(running.app); }
});
