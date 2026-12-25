import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// QR photo-transfer persistence against a real, disposable PostgreSQL
// database (migration 066). Run with e.g.
//   VIDYANIDHI_QR_TEST_DB=vidyanidhi_test_qr PGHOST=127.0.0.1 PGPORT=55433 \
//   PGUSER=postgres VIDYANIDHI_PSQL_BIN=/path/to/psql \
//   node --test test/photo-transfer-db.test.mjs
// A separate env name from VIDYANIDHI_TEST_DB keeps this from racing
// database.test.mjs over the same fresh database under `npm test`.
const database = process.env.VIDYANIDHI_QR_TEST_DB;
const migrations = new URL('../db/migrations/', import.meta.url);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const jpeg = label => Buffer.concat([
  Buffer.from([255, 216, 255, 224]), Buffer.from(label), Buffer.from([255, 217]),
]);

test('QR photo transfers persist in the database across app restarts', {skip:!database}, async () => {
  assert.match(database, /^vidyanidhi_test_[a-z0-9_]+$/, 'Use a disposable test database');
  const sql = input => execFileSync(process.env.VIDYANIDHI_PSQL_BIN || 'psql',
    ['-X', '-w', '-Atq', '-v', 'ON_ERROR_STOP=1', '-d', database],
    { input, encoding:'utf8', timeout:30000 }).trim();
  assert.equal(sql("SELECT to_regnamespace('vidyanidhi') IS NULL;"), 't', 'Test database must be empty');
  const files = readdirSync(migrations).filter(file => /^\d{3}_.+\.sql$/.test(file)).sort();
  for (const file of files) sql(readFileSync(new URL(file, migrations), 'utf8'));
  assert.equal(Number(sql('SELECT count(*) FROM vidyanidhi.schema_migrations;')), files.length);
  assert.equal(sql('SELECT max(version) FROM vidyanidhi.schema_migrations;'), '83');
  assert.equal(sql('SELECT count(*) FROM vidyanidhi.schema_migrations WHERE version=65;'), '0',
    '065 stays reserved for the D1 branch');

  const password = 'qr-test-password';
  const salt = randomBytes(16);
  const digest = scryptSync(password, salt, 64, {N:32768, r:8, p:3, maxmem:64*1024*1024});
  const passwordHash = 'scrypt$32768$8$3$' + salt.toString('hex') + '$' + digest.toString('hex');
  sql("INSERT INTO vidyanidhi.societies(name) VALUES ('QR test');" +
    "INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required) " +
    "SELECT id,'admin@example.test','" + passwordHash + "','admin',true,false FROM vidyanidhi.societies;" +
    "INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required,can_register_members) " +
    "SELECT id,'manager@example.test','" + passwordHash + "','manager',true,false,true FROM vidyanidhi.societies;" +
    "INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required) " +
    "SELECT id,'officer@example.test','" + passwordHash + "','credit_officer',true,false FROM vidyanidhi.societies;");
  const adminId = sql("SELECT id FROM vidyanidhi.staff_accounts WHERE username='admin@example.test';");
  const managerId = sql("SELECT id FROM vidyanidhi.staff_accounts WHERE username='manager@example.test';");
  const officerId = sql("SELECT id FROM vidyanidhi.staff_accounts WHERE username='officer@example.test';");
  sql("INSERT INTO vidyanidhi.members(society_id,member_number,full_name,registered_by) " +
    "SELECT id,'QR-1','QR Member One'," + adminId + " FROM vidyanidhi.societies;" +
    "INSERT INTO vidyanidhi.members(society_id,member_number,full_name,registered_by) " +
    "SELECT id,'QR-2','QR Member Two'," + managerId + " FROM vidyanidhi.societies;");
  const memberId = sql("SELECT id FROM vidyanidhi.members WHERE member_number='QR-1';");
  const managerMemberId = sql("SELECT id FROM vidyanidhi.members WHERE member_number='QR-2';");

  async function startApp() {
    const app = spawn(process.execPath, ['--input-type=module', '-e',
      'import {server} from "./server.mjs"; server.listen(0,"127.0.0.1",()=>console.log(server.address().port));'],
    {cwd:new URL('../', import.meta.url),
     env:{...process.env, VIDYANIDHI_DB_NAME:database,
       VIDYANIDHI_DB_HOST:process.env.VIDYANIDHI_DB_HOST || process.env.PGHOST || '127.0.0.1',
       VIDYANIDHI_DB_USER:process.env.VIDYANIDHI_DB_USER || process.env.PGUSER || 'postgres',
       VIDYANIDHI_DB_PORT:process.env.VIDYANIDHI_DB_PORT || process.env.PGPORT || '',
       VIDYANIDHI_PUBLIC_ORIGIN:'https://example.test'},
     stdio:['ignore', 'pipe', 'inherit']});
    const port = await Promise.race([
      once(app.stdout, 'data').then(([data]) => Number(data)),
      once(app, 'exit').then(() => { throw Error('Test app exited before listening'); }),
    ]);
    return {app, origin:'http://127.0.0.1:' + port};
  }
  async function stopApp(running) {
    const done = once(running.app, 'exit');
    running.app.kill();
    await done;
  }
  let running = await startApp();
  try {
    const login = async email => {
      const response = await fetch(running.origin + '/login', {
        method:'POST', redirect:'manual',
        headers:{origin:running.origin, 'content-type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({email, password}),
      });
      await response.arrayBuffer();
      assert.equal(response.status, 303, 'login ' + email);
      return response.headers.get('set-cookie').split(';', 1)[0];
    };
    const admin = await login('admin@example.test');
    const manager = await login('manager@example.test');
    const officer = await login('officer@example.test');
    const get = (path, cookie) => fetch(running.origin + path,
      {redirect:'manual', headers:cookie ? {cookie} : {}});
    const postForm = (path, fields, cookie) => fetch(running.origin + path, {
      method:'POST', redirect:'manual',
      headers:{origin:running.origin, 'content-type':'application/x-www-form-urlencoded',
        ...(cookie ? {cookie} : {})},
      body:new URLSearchParams(fields),
    });
    const startTransfer = async (cookie, kind, id, profileFlow = false) => {
      const response = await postForm('/photo-transfer/start', {kind, id,...(profileFlow?{profile_flow:'1'}:{})}, cookie);
      await response.arrayBuffer();
      assert.equal(response.status, 303, 'start ' + kind);
      const key = new URL(response.headers.get('location'), running.origin).searchParams.get('key');
      assert.match(key, /^[a-f0-9]{64}$/, 'bearer key is 32 bytes');
      return key;
    };
    const upload = async (key, bytes, side = '', cookie = '') => {
      const form = new FormData();
      form.append('photo', new Blob([bytes], {type:'image/jpeg'}), 'photo.jpg');
      return fetch(running.origin + '/photo-transfer/phone?key=' + key + side, {
        method:'POST', redirect:'manual', headers:{origin:running.origin,...(cookie?{cookie}:{})}, body:form,
      });
    };
    const status = async (key, cookie) => {
      const response = await get('/photo-transfer/status?key=' + key, cookie);
      return {code:response.status, body:response.status === 200 ? await response.json() : await response.text()};
    };
    const transferCount = () => Number(sql('SELECT count(*) FROM vidyanidhi.photo_transfers;'));

    // Rendering a page never creates a transfer; opening a QR is a POST.
    const beforeRender = transferCount();
    const directory = await get('/members', admin);
    assert.equal(directory.status, 200);
    const directoryHtml = await directory.text();
    assert.match(directoryHtml, /action="\/photo-transfer\/start"/);
    assert.doesNotMatch(directoryHtml, /\/photo-transfer\?key=/);
    const dashboard = await get('/office', manager);
    assert.equal(dashboard.status, 200);
    const dashboardHtml = await dashboard.text();
    assert.match(dashboardHtml, /action="\/photo-transfer\/start"/);
    assert.doesNotMatch(dashboardHtml, /\/photo-transfer\?key=/);
    assert.equal(transferCount(), beforeRender, 'GET render created no transfer');

    // Member photo: start, phone seen, restart, upload, confirm.
    const key = await startTransfer(admin, 'member', memberId);
    assert.equal(sql("SELECT token_hash FROM vidyanidhi.photo_transfers WHERE staff_id=" + adminId + ';'),
      sha256(key), 'only the key hash is stored');
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.photo_transfers WHERE token_hash='" + key +
      "' OR thumb_token_hash='" + key + "';"), '0', 'raw key is nowhere in the row');
    let seen = await status(key, admin);
    assert.deepEqual([seen.body.phoneSeen, seen.body.progress, seen.body.ready], [false, 0, false]);
    const phonePage = await get('/photo-transfer/phone?key=' + key);
    assert.equal(phonePage.status, 200);
    await phonePage.text();
    seen = await status(key, admin);
    assert.deepEqual([seen.body.phoneSeen, seen.body.progress], [true, 50]);

    await stopApp(running);
    running = await startApp();
    seen = await status(key, admin);
    assert.equal(seen.code, 200, 'same cookie still owns the transfer after restart');
    assert.equal(seen.body.phoneSeen, true, 'phone-seen survived the restart');
    const desktop = await get('/photo-transfer?key=' + key, admin);
    assert.equal(desktop.status, 200);
    assert.match(await desktop.text(), /qr-code/);

    const photo = jpeg('member-one');
    const expiresBefore = Number(sql('SELECT extract(epoch from expires_at) FROM vidyanidhi.photo_transfers;'));
    const uploaded = await upload(key, photo);
    assert.equal(uploaded.status, 200);
    const uploadedHtml = await uploaded.text();
    const thumb = /thumb=([a-f0-9]{64})/.exec(uploadedHtml)?.[1];
    assert.ok(thumb, 'phone gets a thumbnail token');
    assert.equal(sql('SELECT thumb_token_hash FROM vidyanidhi.photo_transfers;'), sha256(thumb),
      'only the thumbnail hash is stored');
    const expiresAfter = Number(sql('SELECT extract(epoch from expires_at) FROM vidyanidhi.photo_transfers;'));
    assert.ok(expiresAfter > expiresBefore + 240, 'upload bought about five more minutes');
    assert.ok(expiresAfter <= Date.now() / 1000 + 601, 'extension capped at ten minutes from now');

    const duplicateUpload = await upload(key, jpeg('member-duplicate'));
    assert.equal(duplicateUpload.status, 409, 'duplicate upload refused');
    await duplicateUpload.text();

    // Thumbnail exception without a cookie; other officers are refused.
    const thumbImage = await get('/photo-transfer/image?key=' + key + '&thumb=' + thumb);
    assert.equal(thumbImage.status, 200);
    assert.deepEqual(Buffer.from(await thumbImage.arrayBuffer()), photo);
    assert.equal((await status(key, officer)).code, 403, 'other officer cannot read status');
    const otherImage = await get('/photo-transfer/image?key=' + key, officer);
    assert.equal(otherImage.status, 403, 'other officer cannot read the image');
    await otherImage.text();
    const ownImage = await get('/photo-transfer/image?key=' + key, admin);
    assert.equal(ownImage.status, 200);
    assert.deepEqual(Buffer.from(await ownImage.arrayBuffer()), photo);

    // photoSync off: every route refuses, the row and photo stay intact.
    sql('UPDATE vidyanidhi.societies SET mobile_photo_sync=false;');
    assert.equal((await status(key, admin)).code, 403);
    const phoneOff = await get('/photo-transfer/phone?key=' + key);
    assert.equal(phoneOff.status, 403);
    await phoneOff.text();
    const confirmOff = await postForm('/members/profile?id=' + memberId + '&transfer=' + key, {}, admin);
    assert.equal(confirmOff.status, 403);
    await confirmOff.text();
    assert.equal(sql('SELECT photo_bytes IS NOT NULL AND consumed_at IS NULL FROM vidyanidhi.photo_transfers;'),
      't', 'photo intact while QR sync is off');
    sql('UPDATE vidyanidhi.societies SET mobile_photo_sync=true;');
    assert.equal((await status(key, admin)).code, 200, 'sync back on, transfer usable again');

    // Concurrent duplicate confirms: exactly one saves.
    const confirms = await Promise.all([
      postForm('/members/profile?id=' + memberId + '&transfer=' + key, {}, admin),
      postForm('/members/profile?id=' + memberId + '&transfer=' + key, {}, admin),
    ]);
    for (const response of confirms) await response.text();
    assert.deepEqual(confirms.map(response => response.status).sort(), [303, 409],
      'one confirm saves, the duplicate is refused');
    assert.equal(sql("SELECT encode(photo_bytes,'base64') FROM vidyanidhi.members WHERE id=" + memberId + ';'),
      photo.toString('base64'), 'saved photo is the uploaded photo, saved once');
    assert.equal(sql('SELECT consumed_at IS NOT NULL AND photo_bytes IS NULL AND thumb_token_hash IS NULL ' +
      'FROM vidyanidhi.photo_transfers;'), 't', 'consume destroyed the stored bytes');
    const third = await postForm('/members/profile?id=' + memberId + '&transfer=' + key, {}, admin);
    assert.equal(third.status, 409, 'consumed transfer cannot confirm again');
    await third.text();

    // Officer photo confirm through the same atomic claim.
    const officerKey = await startTransfer(admin, 'officer', officerId);
    assert.equal((await upload(officerKey, jpeg('officer-photo'))).status, 200);
    const officerConfirm = await postForm('/admin/officer?id=' + officerId + '&transfer=' + officerKey, {}, admin);
    assert.equal(officerConfirm.status, 303);
    await officerConfirm.text();
    assert.equal(sql('SELECT photo_bytes IS NOT NULL FROM vidyanidhi.staff_accounts WHERE id=' + officerId + ';'), 't');
    const officerAgain = await postForm('/admin/officer?id=' + officerId + '&transfer=' + officerKey, {}, admin);
    assert.equal(officerAgain.status, 409);
    await officerAgain.text();

    // Member photo changes are admin-only (076): a manager cannot even start one.
    const managerStart = await postForm('/photo-transfer/start', {kind:'member', id:managerMemberId}, manager);
    assert.equal(managerStart.status, 403, 'manager cannot change a member photo');
    await managerStart.text();

    // NID two sides, duplicate sides refused, restart keeps readiness.
    const nidKey = await startTransfer(admin, 'nid', '');
    const front = await upload(nidKey, jpeg('nid-front'));
    assert.equal(front.status, 303, 'front upload moves to the back side');
    await front.text();
    const frontAgain = await upload(nidKey, jpeg('nid-front-again'));
    assert.equal(frontAgain.status, 409, 'duplicate front refused');
    await frontAgain.text();
    const back = await upload(nidKey, jpeg('nid-back'), '&side=back');
    assert.equal(back.status, 200);
    await back.text();
    const backAgain = await upload(nidKey, jpeg('nid-back-again'), '&side=back');
    assert.equal(backAgain.status, 409, 'duplicate back refused');
    await backAgain.text();
    await stopApp(running);
    running = await startApp();
    const nidStatus = await status(nidKey, admin);
    assert.deepEqual([nidStatus.body.hasFront, nidStatus.body.hasBack, nidStatus.body.ready,
      nidStatus.body.progress], [true, true, true, 100]);
    const nidDesktop = await get('/photo-transfer?key=' + nidKey, admin);
    assert.equal(nidDesktop.status, 200);
    const preview = await nidDesktop.text();
    assert.match(preview, /alt="NID-এর সামনের ছবি"/);
    assert.match(preview, /alt="NID-এর পেছনের ছবি"/);
    assert.match(preview, /তথ্য পড়ুন/);
    // OCR: with tesseract present the read consumes exactly once; without
    // it the 503 must leave the transfer unconsumed for retry.
    const ocr = await postForm('/members/nid?transfer=' + nidKey, {}, admin);
    await ocr.text();
    if (ocr.status === 200) {
      assert.equal(sql("SELECT consumed_at IS NOT NULL FROM vidyanidhi.photo_transfers WHERE token_hash='" +
        sha256(nidKey) + "';"), 't', 'successful OCR consumed the transfer');
      const ocrAgain = await postForm('/members/nid?transfer=' + nidKey, {}, admin);
      assert.equal(ocrAgain.status, 409, 'duplicate OCR refused');
      await ocrAgain.text();
    } else {
      assert.equal(ocr.status, 503, 'only a missing OCR engine may fail here');
      assert.equal(sql("SELECT consumed_at IS NULL AND photo_bytes IS NOT NULL AND back_bytes IS NOT NULL " +
        "FROM vidyanidhi.photo_transfers WHERE token_hash='" + sha256(nidKey) + "';"), 't',
        'failed OCR kept both sides for retry');
    }

    // One live transfer per session: a new QR replaces the old key.
    const firstKey = await startTransfer(admin, 'nid', '');
    const secondKey = await startTransfer(admin, 'nid', '');
    assert.equal((await status(firstKey, admin)).code, 404, 'replaced key is dead');
    assert.equal((await status(secondKey, admin)).code, 200);
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.photo_transfers WHERE consumed_at IS NULL AND staff_id=' +
      adminId + ';'), '1', 'one live transfer for the session');

    // Expiry: backdated transfer is dead everywhere and cleaned on start.
    sql("UPDATE vidyanidhi.photo_transfers SET created_at=now()-interval '10 minutes', " +
      "expires_at=now()-interval '1 minute' WHERE token_hash='" +
      sha256(secondKey) + "';");
    assert.equal((await status(secondKey, admin)).code, 404, 'expired status refused');
    const expiredPhone = await get('/photo-transfer/phone?key=' + secondKey);
    assert.equal(expiredPhone.status, 404, 'expired phone link refused');
    await expiredPhone.text();
    await startTransfer(admin, 'nid', '');
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.photo_transfers WHERE token_hash='" +
      sha256(secondKey) + "';"), '0', 'expired row cleaned up on next start');

    // A member's photo and both document sides use one QR and one target.
    const memberQr=await startTransfer(admin,'member',memberId,true);
    const phasePath='/photo-transfer/phone?key='+memberQr+'&phase=1';
    const nextPhasePath='/photo-transfer/nid?key='+memberQr;
    const profileUpload=jpeg('shared-qr-profile');
    assert.equal((await postForm(nextPhasePath,{},admin)).status,409,'photo precedes the NID step');
    assert.equal((await get(phasePath)).status,200);
    const profileResponse=await upload(memberQr,profileUpload,'&upload=profile');
    assert.equal(profileResponse.status,200);
    assert.match(await profileResponse.text(),/ছবি সদস্যের প্রোফাইলে যুক্ত হয়েছে/);
    assert.equal(sql("SELECT encode(photo_bytes,'hex') FROM vidyanidhi.members WHERE id="+memberId),
      profileUpload.toString('hex'));
    assert.equal((await postForm(nextPhasePath,{},officer)).status,403);
    const nextPhase=await postForm(nextPhasePath,{},admin);
    assert.equal(nextPhase.status,303);
    assert.equal(nextPhase.headers.get('location'),'/photo-transfer?key='+memberQr);
    assert.deepEqual(await (await get(phasePath)).json(),{nid:true});
    assert.equal((await upload(memberQr,profileUpload,'&upload=profile')).status,409,'old photo form cannot upload an NID side');
    const documentFront=jpeg('shared-qr-front');
    const documentBack=jpeg('shared-qr-back');
    assert.equal((await upload(memberQr,documentFront,'&upload=nid')).status,303);
    assert.equal((await upload(memberQr,documentBack,'&side=back&upload=nid')).status,200);
    assert.equal((await status(memberQr,admin)).body.ready,true);
    assert.equal((await get('/photo-transfer/image?key='+memberQr+'&side=back')).status,403);
    assert.equal(sql("SELECT encode(front_bytes,'hex')||':'||encode(back_bytes,'hex') "+
      'FROM vidyanidhi.member_identity_documents WHERE member_id='+memberId),
      documentFront.toString('hex')+':'+documentBack.toString('hex'));
    assert.equal(sql("SELECT encode(photo_bytes,'hex') FROM vidyanidhi.members WHERE id="+memberId),
      profileUpload.toString('hex'),'the NID never overwrites the profile photo');
    assert.doesNotMatch(await (await get('/photo-transfer?key='+memberQr,admin)).text(),/তথ্য পড়ুন/);

    // The mobile profile flow uses the same authorized save, then opens NID
    // directly in that session when the officer chooses the next step.
    const mobileProfileStart=await fetch(running.origin+'/photo-transfer/start',{
      method:'POST',redirect:'manual',headers:{origin:running.origin,cookie:admin,
        'content-type':'application/x-www-form-urlencoded','user-agent':'Android Mobile'},
      body:new URLSearchParams({kind:'member',id:memberId,profile_flow:'1'}),
    });
    assert.equal(mobileProfileStart.status,303);
    const mobileProfileLocation=mobileProfileStart.headers.get('location');
    assert.match(mobileProfileLocation,/^\/photo-transfer\/phone\?key=[a-f0-9]{64}&direct=1$/);
    const mobileProfileKey=new URL(mobileProfileLocation,running.origin).searchParams.get('key');
    assert.match(await (await get(mobileProfileLocation,admin)).text(),/প্রোফাইলের ছবি তুলুন/);
    const mobileProfilePhoto=jpeg('mobile profile');
    const mobileProfileResponse=await upload(mobileProfileKey,mobileProfilePhoto,'&direct=1&upload=profile',admin);
    assert.equal(mobileProfileResponse.status,200);
    assert.match(await mobileProfileResponse.text(),/NID-এর দুই পাশ তুলুন/);
    assert.equal(sql("SELECT encode(photo_bytes,'hex') FROM vidyanidhi.members WHERE id="+memberId),
      mobileProfilePhoto.toString('hex'));
    const mobileProfileNext=await postForm('/photo-transfer/nid?key='+mobileProfileKey+'&direct=1',{},admin);
    assert.equal(mobileProfileNext.status,303);
    assert.equal(mobileProfileNext.headers.get('location'),mobileProfileLocation);
    assert.equal((await upload(mobileProfileKey,documentFront,'&direct=1&upload=nid',admin)).status,303);
    assert.equal((await upload(mobileProfileKey,documentBack,'&direct=1&side=back&upload=nid',admin)).status,200);
    assert.match(await (await get(mobileProfileLocation,admin)).text(),/সদস্যের প্রোফাইলে ফিরুন/);

    // Expense QR feeds a draft receipt and does not expose it to other sessions.
    assert.equal((await postForm('/photo-transfer/start',{kind:'expense'},officer)).status,403);
    const expenseStart=await postForm('/photo-transfer/start',{kind:'expense'},admin);
    assert.equal(expenseStart.status,200);
    const expenseKey=(await expenseStart.json()).key;
    assert.match(await (await get('/photo-transfer/phone?key='+expenseKey)).text(),/রসিদের ছবি তুলুন/);
    const expensePhoto=jpeg('expense-receipt');
    assert.equal((await upload(expenseKey,expensePhoto)).status,200);
    assert.equal((await status(expenseKey,manager)).code,403);
    assert.equal((await status(expenseKey,admin)).body.ready,true);
    const file=await get('/photo-transfer/image?key='+expenseKey,admin);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()),expensePhoto);
    const entry=await get('/reports/expenses',admin);
    const requestId=/name="request_id" value="([^"]+)"/.exec(await entry.text())[1];
    const day=sql("SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date;");
    const draft=new FormData();
    for(const [field,value] of Object.entries({action:'record',request_id:requestId,day,account:'expense_5101_rent',method:'cash',amount:'6000',note:'QR test',confirm:'yes'}))draft.set(field,value);
    draft.set('photo',new Blob([expensePhoto],{type:'image/jpeg'}),'receipt.jpg');
    const saved=await fetch(running.origin+'/reports/expenses',{method:'POST',redirect:'manual',headers:{origin:running.origin,cookie:admin},body:draft});
    assert.equal(saved.status,303);
    const voucher=sql("SELECT id FROM vidyanidhi.expense_vouchers WHERE request_id='"+requestId+"';");
    assert.ok(voucher);
    const stored=await get('/reports/expenses/receipt?id='+voucher,admin);
    assert.equal(stored.status,200);
    assert.deepEqual(Buffer.from(await stored.arrayBuffer()),expensePhoto);
    assert.equal((await get('/reports/expenses/receipt?id='+voucher,officer)).status,403);

    // A receipt is saved while the voucher is pending. Only the checker can post.
    const approve=(pin,cookie=manager,id=voucher)=>postForm('/reports/expenses',
      {action:'approve',voucher:id,confirm:'yes',pin},cookie);
    const state=id=>sql("SELECT status||':'||coalesce(decided_by::text,'') FROM vidyanidhi.expense_vouchers WHERE id="+id);
    assert.equal(state(voucher),'pending:');
    assert.equal((await approve('1234')).status,400);
    assert.equal((await postForm('/office/staff-pins',{password,new_pin:'1234'},manager)).status,303);
    assert.equal((await postForm('/office/staff-pins',{password,new_pin:'6789'},admin)).status,303);
    assert.equal((await approve('6789',admin)).status,400);
    assert.equal((await approve('1234',officer)).status,403);
    assert.equal((await approve('')).status,400);
    for(let n=0;n<5;n++)assert.equal((await approve('6789')).status,400);
    assert.equal(sql('SELECT pin_locked_until>now() FROM vidyanidhi.staff_accounts WHERE id='+managerId),'t');
    assert.equal((await approve('1234')).status,400);
    assert.equal(state(voucher),'pending:');
    sql("UPDATE vidyanidhi.staff_accounts SET pin_locked_until=now()-interval '1 minute' WHERE id="+managerId);
    sql(`INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind)
        VALUES (1,'cash_on_hand','Cash','asset'),(1,'opening_equity','Opening','equity') ON CONFLICT DO NOTHING;
      INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by) VALUES (1,'${day}','Opening',${adminId});
      INSERT INTO vidyanidhi.journal_lines(society_id,journal_id,line_number,account_code,side,amount_bdt)
        VALUES (1,1,1,'cash_on_hand','debit',20000),(1,1,2,'opening_equity','credit',20000);
      UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE id=1;`);
    assert.equal((await approve('১২৩৪')).status,303);
    assert.equal(state(voucher),'posted:'+managerId);
    assert.equal((await approve('1234')).status,400);
    const second=sql(`SELECT vidyanidhi.record_expense(1,${managerId},gen_random_uuid(),'${day}','expense_5101_rent','cash',5000.01,'Second');`);
    assert.equal((await approve('6789',admin,second)).status,303);
    assert.equal(state(second),'posted:'+adminId);
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.audit_events WHERE event_type='expense_approved'"),'2');

    const undo=reason=>postForm('/reports/expenses',{action:'reverse',voucher,confirm:'yes',
      request_id:sql('SELECT gen_random_uuid();'),reason},manager);
    assert.equal((await undo('   ')).status,400);
    assert.equal((await undo('ভুল খাত')).status,303);
    assert.match(state(voucher),/^reversed:/);
    assert.equal((await undo('আবার')).status,400);
    const history=await (await get('/reports/expenses',manager)).text();
    assert.match(history,/directory-pill">উল্টো এন্ট্রি</);
    assert.match(history,/বাতিলের কারণ: ভুল খাত/);
    assert.deepEqual(Buffer.from(await (await get('/reports/expenses/receipt?id='+voucher,admin)).arrayBuffer()),expensePhoto);

    const book=await get('/reports/cashbook?day='+day,admin);
    assert.equal(book.status,200);
    const ledgerHtml=await book.text();
    assert.match(ledgerHtml,/class="cashbook-row"[^>]*><td><a[^>]*>[০-৯]{2}:[০-৯]{2}</);
    assert.match(ledgerHtml,/প্রাপ্তি \+ আগের নগদ<br><strong>৳২৬,০০০\.০০/);
    assert.match(ledgerHtml,/data-counted-out>৳২৬,০০০\.০০/);
    const bookPath='/reports/cashbook?day='+day;
    const closeDay=(counted,user=manager)=>postForm(bookPath,{counted},user);
    assert.equal((await postForm('/reports/cashbook',{counted:'14999.99'},admin)).status,400);
    const invalidBook=await get(bookPath+'&day='+day,admin);
    assert.equal(invalidBook.status,400);
    assert.doesNotMatch(await invalidBook.text(),/id="close-day-submit"/);
    assert.equal((await closeDay('14999.99',officer)).status,403);
    assert.equal((await closeDay('15000')).status,409);
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.cash_closings'),'0');
    assert.equal((await closeDay('১৪,৯৯৯.৯৯')).status,303);
    assert.equal((await closeDay('14999.99')).status,303);
    assert.equal((await closeDay('15000')).status,409);
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.cash_closings'),'1');
    const closedBook=await (await get(bookPath,admin)).text();
    assert.match(closedBook,/data-match="true">✓ .*দিন বন্ধ · পার্থক্য ৳০/);
    assert.doesNotMatch(closedBook,/id="close-day-submit"/);
    assert.throws(()=>sql(`SELECT vidyanidhi.record_expense(1,${adminId},gen_random_uuid(),'${day}','expense_5101_rent','cash',10,'Closed');`),/closed|55000/);
    const trial=await get(bookPath+'&view=ledger',manager);
    assert.equal(trial.status,200);
    const trialHtml=await trial.text();
    assert.match(trialHtml,/trial-ok[^>]*>✓ ডেবিট = ক্রেডিট/);
    assert.match(trialHtml,/<tfoot>.*৳২০,০০০.*৳২০,০০০/);
    assert.equal((await get(bookPath+'&view=ledger',officer)).status,403);
    const dailyPage=await get('/reports/daily?day='+day,manager);
    assert.equal(dailyPage.status,200);
    assert.match(await dailyPage.text(),/দৈনিক আদায় · অফিসারভিত্তিক[\s\S]*<tfoot>/);
    assert.equal((await get('/reports/daily?day='+day+'&day='+day,manager)).status,400);
    // Mobile registration opens the camera instead of a QR and completes
    // both NID sides in the same logged-in browser.
    const mobileStart = await postForm('/photo-transfer/start', {kind:'nid',id:'',direct:'1'}, admin);
    assert.equal(mobileStart.status,303);
    const mobileLocation=mobileStart.headers.get('location');
    assert.match(mobileLocation,/^\/photo-transfer\/phone\?key=[a-f0-9]{64}&direct=1$/);
    const mobileKey=new URL(mobileLocation,running.origin).searchParams.get('key');
    assert.equal((await get(mobileLocation,manager)).status,403);
    assert.equal((await get(mobileLocation)).status,403);
    const cameraPage=await (await get(mobileLocation,admin)).text();
    assert.match(cameraPage,/capture="environment"/);
    assert.match(cameraPage,/NID-এর সামনের ছবি তুলুন/);
    const mobileFront=await upload(mobileKey,jpeg('mobile front'),'&direct=1',admin);
    assert.equal(mobileFront.status,303);
    assert.match(mobileFront.headers.get('location'),/&direct=1&side=back$/);
    assert.match(await (await get(mobileFront.headers.get('location'),admin)).text(),/NID-এর পেছনের ছবি তুলুন/);
    const mobileBack=await upload(mobileKey,jpeg('mobile back'),'&direct=1&side=back',admin);
    assert.equal(mobileBack.status,200);
    const mobileComplete=await mobileBack.text();
    assert.match(mobileComplete,/তথ্য পড়ুন/);
    assert.match(mobileComplete,/alt="NID-এর সামনের ছবি"/);
    assert.match(mobileComplete,/alt="NID-এর পেছনের ছবি"/);
    assert.match(await (await get(mobileLocation,admin)).text(),/তথ্য পড়ুন/);
    const pcStart=await postForm('/photo-transfer/start',{kind:'nid',id:''},admin);
    assert.equal(pcStart.status,303);
    assert.match(pcStart.headers.get('location'),/^\/photo-transfer\?key=[a-f0-9]{64}$/);

    // Cap: 100 live transfers refuse a new start with 429.
    sql('INSERT INTO vidyanidhi.staff_sessions(token_hash,society_id,staff_id,expires_at,temporary) ' +
      "SELECT lpad(to_hex(i),64,'0'),(SELECT id FROM vidyanidhi.societies)," + adminId +
      ",now()+interval '1 hour',false FROM generate_series(1,100) i;" +
      'INSERT INTO vidyanidhi.photo_transfers(token_hash,society_id,staff_id,session_token_hash,kind,expires_at) ' +
      "SELECT lpad(to_hex(1000+i),64,'0'),(SELECT id FROM vidyanidhi.societies)," + adminId +
      ",lpad(to_hex(i),64,'0'),'nid',now()+interval '5 minutes' FROM generate_series(1,100) i;");
    const capped = await postForm('/photo-transfer/start', {kind:'member', id:memberId}, admin);
    assert.equal(capped.status, 429, 'cap of 100 live transfers');
    await capped.text();
    sql("DELETE FROM vidyanidhi.staff_sessions WHERE token_hash IN " +
      "(SELECT lpad(to_hex(i),64,'0') FROM generate_series(1,100) i);");
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.photo_transfers WHERE token_hash IN " +
      "(SELECT lpad(to_hex(1000+i),64,'0') FROM generate_series(1,100) i);"), '0',
      'deleting sessions cascades their transfers');

    // Logout and idle lock cascade the session's transfer away.
    const logoutKey = await startTransfer(admin, 'member', memberId);
    const logout = await postForm('/logout', {}, admin);
    assert.equal(logout.status, 303);
    await logout.text();
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.photo_transfers WHERE token_hash='" +
      sha256(logoutKey) + "';"), '0', 'logout cascaded the transfer');
    assert.equal((await status(logoutKey, admin)).code, 404);
    const lockKey = await startTransfer(manager, 'nid', '');
    const expiry=()=>sql("SELECT round(extract(epoch from expires_at)*1000)::bigint FROM vidyanidhi.staff_sessions WHERE staff_id="+managerId);
    const beforeLock=expiry();
    const stale=await fetch(running.origin+'/office/lock',{method:'POST',
      headers:{origin:running.origin,cookie:manager,'x-office-account':managerId,'x-office-scope':'previous'}});
    assert.equal(stale.status,409);
    assert.equal(expiry(),beforeLock);
    const lock = await fetch(running.origin + '/office/lock',
      {method:'POST', headers:{origin:running.origin, cookie:manager}});
    assert.equal(lock.status, 200);
    const {challenge}=await lock.json();
    assert.ok(challenge);
    const unlock=()=>fetch(running.origin+'/office/unlock',{method:'POST',
      headers:{origin:running.origin,'x-office-account':managerId,'content-type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({challenge,pin:'1234'})});
    const unlocked=await unlock();
    assert.equal(unlocked.status,200);
    assert.equal(expiry(),beforeLock,'PIN restores only the remaining time');
    assert.equal((await unlock()).status,401,'cannot reuse PIN challenge');
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.photo_transfers WHERE token_hash='" +
      sha256(lockKey) + "';"), '0', 'idle lock cascaded the transfer');
  } finally {
    await stopApp(running);
  }
});
