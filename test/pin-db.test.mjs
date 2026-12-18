import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// PIN officer switch (migration 072, storyboard note 5) against a real,
// disposable PostgreSQL database and the real HTTP server. Run with e.g.
//   VIDYANIDHI_PIN_TEST_DB=vidyanidhi_test_pin PGHOST=127.0.0.1 \
//   PGPORT=55433 PGUSER=postgres VIDYANIDHI_PSQL_BIN=/path/to/psql \
//   node --test test/pin-db.test.mjs
const database = process.env.VIDYANIDHI_PIN_TEST_DB;
const migrations = new URL('../db/migrations/', import.meta.url);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const bn = digits => digits.replace(/[0-9]/g, d => '০১২৩৪৫৬৭৮৯'[Number(d)]);

test('PIN switch: marked device, temporary PIN, lock, park, audit, recorded_by',
  {skip:!database}, async () => {
  assert.match(database, /^vidyanidhi_test_[a-z0-9_]+$/, 'Use a disposable test database');
  const sql = input => execFileSync(process.env.VIDYANIDHI_PSQL_BIN || 'psql',
    ['-X', '-w', '-Atq', '-v', 'ON_ERROR_STOP=1', '-d', database],
    { input, encoding:'utf8', timeout:30000 }).trim();
  assert.equal(sql("SELECT to_regnamespace('vidyanidhi') IS NULL;"), 't', 'Test database must be empty');
  const files = readdirSync(migrations).filter(file => /^\d{3}_.+\.sql$/.test(file)).sort();
  for (const file of files) sql(readFileSync(new URL(file, migrations), 'utf8'));
  assert.equal(sql('SELECT max(version) FROM vidyanidhi.schema_migrations;'), '72');
  assert.equal(sql('SELECT count(*) FROM vidyanidhi.schema_migrations WHERE version=65;'), '0',
    '065 stays reserved for the D1 branch');
  assert.equal(sql("SELECT count(*) FROM pg_tables WHERE schemaname='vidyanidhi' " +
    "AND tablename IN ('office_devices','staff_pins','office_parked_sessions');"), '3');

  const password = 'pin-test-password';
  const salt = randomBytes(16);
  const digest = scryptSync(password, salt, 64, {N:32768, r:8, p:3, maxmem:64*1024*1024});
  const passwordHash = 'scrypt$32768$8$3$' + salt.toString('hex') + '$' + digest.toString('hex');
  const staff = (email, name, role, extra = '') =>
    "INSERT INTO vidyanidhi.staff_accounts(society_id,username,display_name,password_hash,role,enabled,password_change_required" +
    extra + ") SELECT id,'" + email + "','" + name + "','" + passwordHash + "','" + role +
    "',true,false" + (extra ? ',true' : '') + ' FROM vidyanidhi.societies;';
  sql("INSERT INTO vidyanidhi.societies(name,shared_pc_mode) VALUES ('PIN test',true);" +
    staff('admin@example.test', 'অ্যাডমিন এক', 'admin') +
    staff('manager@example.test', 'রহিমা খাতুন', 'manager', ',can_collect_members') +
    staff('officer@example.test', 'সুমি আক্তার', 'credit_officer') +
    staff('officer2@example.test', 'ফারুক আহমেদ', 'credit_officer'));
  const idOf = email => sql("SELECT id FROM vidyanidhi.staff_accounts WHERE username='" + email + "';");
  const adminId = idOf('admin@example.test');
  const managerId = idOf('manager@example.test');
  const officerId = idOf('officer@example.test');
  const officer2Id = idOf('officer2@example.test');
  sql("INSERT INTO vidyanidhi.members(society_id,member_number,full_name,registered_by,status) " +
    "SELECT id,'PIN-1','পরীক্ষার সদস্য'," + managerId + ",'active' FROM vidyanidhi.societies;");
  const memberId = sql("SELECT id FROM vidyanidhi.members WHERE member_number='PIN-1';");
  sql('INSERT INTO vidyanidhi.member_assignments(society_id,member_id,officer_id) VALUES (1,' +
    memberId + ',' + officerId + ');');
  const assignmentId = sql('SELECT id FROM vidyanidhi.member_assignments;');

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
  const origin = 'http://127.0.0.1:' + port;
  try {
    const cookiesOf = response => (response.headers.getSetCookie?.() ||
      [response.headers.get('set-cookie')].filter(Boolean))
      .map(cookie => cookie.split(';', 1)[0]);
    const jar = (...parts) => parts.flat().filter(Boolean).join('; ');
    const login = async (email, cookie = '') => {
      const response = await fetch(origin + '/login', {
        method:'POST', redirect:'manual',
        headers:{origin, 'content-type':'application/x-www-form-urlencoded',
          ...(cookie ? {cookie} : {})},
        body:new URLSearchParams({email, password}),
      });
      const body = await response.text();
      return {status:response.status, cookies:cookiesOf(response), body,
        location:response.headers.get('location')};
    };
    const get = (path, cookie = '') => fetch(origin + path,
      {redirect:'manual', headers:cookie ? {cookie} : {}});
    const postForm = (path, fields, cookie = '') => fetch(origin + path, {
      method:'POST', redirect:'manual',
      headers:{origin, 'content-type':'application/x-www-form-urlencoded',
        ...(cookie ? {cookie} : {})},
      body:new URLSearchParams(fields),
    });
    const auditCount = (type, actor = '') => Number(sql(
      "SELECT count(*) FROM vidyanidhi.audit_events WHERE event_type='" + type + "'" +
      (actor ? ' AND actor_id=' + actor : '') + ';'));

    // Unmarked device: every PIN endpoint is closed, password login works.
    const managerLogin = await login('manager@example.test');
    assert.equal(managerLogin.status, 303);
    let manager = jar(managerLogin.cookies);
    for (const [path, fields] of [
      ['/office/switch', {staff_id:officerId, pin:'5827'}],
      ['/office/staff/' + officerId + '/pin', {own_pin:'5827', password}],
      ['/office/pin/set', {password, new_pin:'5827', confirm_pin:'5827'}],
    ]) {
      const response = await postForm(path, fields, manager);
      await response.arrayBuffer();
      assert.equal(response.status, 403, path + ' closed on an unmarked device');
    }
    const unmarkedPanel = await get('/office/switch', manager);
    await unmarkedPanel.arrayBuffer();
    assert.equal(unmarkedPanel.status, 403, 'switch panel closed unmarked');

    // Manager marks this PC with password; cookie flags + hash-only storage.
    const wrongMark = await postForm('/office/device/mark', {password:'wrong'}, manager);
    await wrongMark.arrayBuffer();
    assert.equal(wrongMark.status, 401);
    const mark = await postForm('/office/device/mark', {password}, manager);
    await mark.arrayBuffer();
    assert.equal(mark.status, 303);
    const deviceSetCookie = (mark.headers.getSetCookie?.() || [])
      .find(cookie => cookie.startsWith('__Host-vidyanidhi-device='));
    assert.ok(deviceSetCookie, 'device cookie set');
    assert.match(deviceSetCookie, /HttpOnly/);
    assert.match(deviceSetCookie, /Secure/);
    assert.match(deviceSetCookie, /SameSite=Strict/);
    const deviceCookie = deviceSetCookie.split(';', 1)[0];
    const deviceToken = deviceCookie.split('=')[1];
    assert.equal(sql('SELECT label FROM vidyanidhi.office_devices;'), 'অফিস পিসি ১');
    assert.equal(sql('SELECT token_hash FROM vidyanidhi.office_devices;'), sha256(deviceToken),
      'only the sha256 of the device token is stored');
    assert.equal(auditCount('office_device_marked', managerId), 1);
    manager = jar(manager, deviceCookie);

    // Admin cannot password-login on the marked PC, and cannot be switched to.
    const adminOnMarked = await login('admin@example.test', deviceCookie);
    assert.equal(adminOnMarked.status, 403, 'admin stays on their own device');
    const adminSwitch = await postForm('/office/switch',
      {staff_id:adminId, pin:'5827'}, manager);
    await adminSwitch.arrayBuffer();
    assert.equal(adminSwitch.status, 403, 'admin switch is 403');

    // Manager bootstraps their own PIN with password, weak PINs rejected.
    for (const weak of ['1111', '1234', '9876', '1990', '2026']) {
      const response = await postForm('/office/pin/set',
        {password, new_pin:weak, confirm_pin:weak}, manager);
      await response.arrayBuffer();
      assert.equal(response.status, 400, 'weak PIN ' + weak + ' rejected');
    }
    const setManager = await postForm('/office/pin/set',
      {password, new_pin:'5827', confirm_pin:'5827'}, manager);
    await setManager.arrayBuffer();
    assert.equal(setManager.status, 303);
    assert.equal(auditCount('pin_set', managerId), 1);

    // Manager issues Sumi a temporary PIN: own PIN + password both required,
    // shown once, 6 digits, 24h, never in audit or stored in plain text.
    const noOwnPin = await postForm('/office/staff/' + officerId + '/pin',
      {password}, manager);
    await noOwnPin.arrayBuffer();
    assert.equal(noOwnPin.status, 401, 'manager issue needs own PIN too');
    const issue = await postForm('/office/staff/' + officerId + '/pin',
      {own_pin:'5827', password}, manager);
    assert.equal(issue.status, 200);
    const issueHtml = await issue.text();
    const shown = /class="temporary-pin"[^>]*>([০-৯]{3}) ([০-৯]{3})</.exec(issueHtml);
    assert.ok(shown, 'temporary PIN shown once, grouped Bengali digits');
    const tempPin = (shown[1] + shown[2]).replace(/[০-৯]/g,
      d => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
    assert.match(tempPin, /^\d{6}$/);
    assert.equal(sql('SELECT temporary FROM vidyanidhi.staff_pins WHERE staff_id=' + officerId + ';'), 't');
    assert.equal(sql('SELECT expires_at > now() + interval \'23 hours\' AND ' +
      'expires_at < now() + interval \'25 hours\' FROM vidyanidhi.staff_pins WHERE staff_id=' +
      officerId + ';'), 't', 'temporary PIN lasts 24 hours');
    assert.equal(sql("SELECT count(*) FROM vidyanidhi.audit_events WHERE target LIKE '%" +
      tempPin + "%';"), '0', 'PIN never reaches the audit');
    assert.equal(auditCount('pin_issued', managerId), 1);
    // Second look: the panel/list never shows it again.
    const dashboard = await (await get('/office', manager)).text();
    assert.doesNotMatch(dashboard, new RegExp(bn(tempPin.slice(0, 3)) + ' ' + bn(tempPin.slice(3))),
      'temporary PIN is not shown a second time');
    assert.match(dashboard, /অফিস পিসি ১/);
    assert.doesNotMatch(dashboard, /অ্যাডমিন এক[\s\S]{0,200}PIN দিয়ে বদলুন/,
      'admin is not in the PIN list');

    // Switch manager -> Sumi with the temporary PIN: parked manager, audit
    // A -> B with device, and Sumi must set her own PIN before the desk.
    const wrongPin = await postForm('/office/switch',
      {staff_id:officerId, pin:'000000'}, manager);
    assert.equal(wrongPin.status, 401);
    assert.match(await wrongPin.text(), /PIN ভুল · আরও ৪ বার/);
    const switched = await postForm('/office/switch',
      {staff_id:officerId, pin:tempPin}, manager);
    await switched.arrayBuffer();
    assert.equal(switched.status, 303);
    assert.equal(switched.headers.get('location'), '/office/pin/set',
      'temporary PIN forces own-PIN setup');
    let officer = jar(cookiesOf(switched), deviceCookie);
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.office_parked_sessions WHERE staff_id=' +
      managerId + ';'), '1', 'manager session parked');
    assert.equal(sql("SELECT target FROM vidyanidhi.audit_events WHERE event_type='officer_switched' " +
      'ORDER BY id DESC LIMIT 1;').startsWith('রহিমা খাতুন → সুমি আক্তার · অফিস পিসি ১ · '), true,
      'officer_switched audit carries A -> B, device and time');
    const deskBlocked = await get('/office', officer);
    await deskBlocked.arrayBuffer();
    assert.equal(deskBlocked.status, 303);
    assert.equal(deskBlocked.headers.get('location'), '/office/pin/set',
      'no desk before own PIN is set');
    const bypass = await postForm('/office/switch',
      {staff_id:managerId, pin:'5827'}, officer);
    await bypass.arrayBuffer();
    assert.equal(bypass.status, 303);
    assert.equal(bypass.headers.get('location'), '/office/pin/set',
      'temporary-PIN session cannot switch away instead of setting a PIN');
    const weakSet = await postForm('/office/pin/set',
      {new_pin:'1234', confirm_pin:'1234'}, officer);
    assert.match(await weakSet.text(), /সহজ PIN চলবে না/);
    const setOfficer = await postForm('/office/pin/set',
      {new_pin:'5827', confirm_pin:'5827'}, officer);
    await setOfficer.arrayBuffer();
    assert.equal(setOfficer.status, 303);
    assert.equal(sql('SELECT temporary FROM vidyanidhi.staff_pins WHERE staff_id=' + officerId + ';'), 'f');
    // The temporary PIN is dead now: switching with it fails.
    const tempReuse = await postForm('/office/switch',
      {staff_id:officerId, pin:tempPin}, officer);
    await tempReuse.arrayBuffer();
    assert.equal(tempReuse.status, 401, 'temporary PIN cannot be used twice');

    // Recorded_by: Sumi collects after the switch, receipt is hers.
    const collect = await postForm('/members/collection?id=' + memberId, {
      assignment_id:assignmentId, request_id:randomUUID(), amount:'500', purpose:'regular',
    }, officer);
    await collect.arrayBuffer();
    assert.equal(collect.status, 303, 'collection after PIN switch');
    assert.equal(sql('SELECT recorded_by FROM vidyanidhi.member_collections ORDER BY id DESC LIMIT 1;'),
      officerId, 'recorded_by is the switched-in officer');

    // Five wrong PINs lock for 15 minutes; remaining tries are shown, the
    // correct PIN is refused while locked, manager unlock restores it.
    for (let attempt = 1; attempt <= 5; attempt++) {
      const response = await postForm('/office/switch',
        {staff_id:officer2Id, pin:'5827'}, officer);
      await response.arrayBuffer();
      assert.equal(response.status, 401, 'officer2 has no PIN yet');
      break;
    }
    const issue2 = await postForm('/office/staff/' + officer2Id + '/pin',
      {own_pin:'5827', password}, officer);
    await issue2.arrayBuffer();
    assert.equal(issue2.status, 403, 'credit officer cannot issue PINs');
    // Back to manager via parked PIN return.
    const backToManager = await postForm('/office/switch',
      {staff_id:managerId, pin:'5827'}, officer);
    await backToManager.arrayBuffer();
    assert.equal(backToManager.status, 303);
    manager = jar(cookiesOf(backToManager), deviceCookie);
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.office_parked_sessions WHERE staff_id=' +
      officerId + ';'), '1', 'Sumi parked on the way back');
    const issueFaruk = await postForm('/office/staff/' + officer2Id + '/pin',
      {own_pin:'5827', password}, manager);
    const farukHtml = await issueFaruk.text();
    const farukShown = /class="temporary-pin"[^>]*>([০-৯]{3}) ([০-৯]{3})</.exec(farukHtml);
    const farukTemp = (farukShown[1] + farukShown[2]).replace(/[০-৯]/g,
      d => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
    const farukSwitch = await postForm('/office/switch',
      {staff_id:officer2Id, pin:farukTemp}, manager);
    await farukSwitch.arrayBuffer();
    let faruk = jar(cookiesOf(farukSwitch), deviceCookie);
    await (await postForm('/office/pin/set',
      {new_pin:'7391', confirm_pin:'7391'}, faruk)).arrayBuffer();
    const toManager2 = await postForm('/office/switch',
      {staff_id:managerId, pin:'5827'}, faruk);
    await toManager2.arrayBuffer();
    manager = jar(cookiesOf(toManager2), deviceCookie);
    for (let attempt = 1; attempt <= 5; attempt++) {
      const response = await postForm('/office/switch',
        {staff_id:officer2Id, pin:'0000'}, manager);
      const html = await response.text();
      if (attempt < 5) {
        assert.equal(response.status, 401);
        assert.match(html, new RegExp('আরও ' + bn(String(5 - attempt)) + ' বার'),
          'remaining tries shown');
      } else {
        assert.match(html, /১৫ মিনিটের জন্য লক/, 'fifth failure locks');
      }
    }
    assert.equal(sql('SELECT locked_until > now() + interval \'14 minutes\' AND ' +
      'locked_until < now() + interval \'16 minutes\' FROM vidyanidhi.staff_pins WHERE staff_id=' +
      officer2Id + ';'), 't', 'lock lasts 15 minutes');
    assert.equal(auditCount('pin_locked', officer2Id), 1);
    assert.equal(auditCount('pin_login_failed', officer2Id), 5);
    const lockedCorrect = await postForm('/office/switch',
      {staff_id:officer2Id, pin:'7391'}, manager);
    assert.equal(lockedCorrect.status, 423, 'correct PIN refused while locked');
    assert.match(await lockedCorrect.text(), /PIN লক আছে/);
    // Time passes: after the lock expires the correct PIN works and the
    // failure counter is reset.
    sql("UPDATE vidyanidhi.staff_pins SET locked_until=now()-interval '1 minute' WHERE staff_id=" +
      officer2Id + ';');
    const afterLock = await postForm('/office/switch',
      {staff_id:officer2Id, pin:'7391'}, manager);
    await afterLock.arrayBuffer();
    assert.equal(afterLock.status, 303, 'PIN works again after 15 minutes');
    assert.equal(sql('SELECT failed_count FROM vidyanidhi.staff_pins WHERE staff_id=' +
      officer2Id + ';'), '0', 'counter reset on success');
    faruk = jar(cookiesOf(afterLock), deviceCookie);
    const toManager3 = await postForm('/office/switch',
      {staff_id:managerId, pin:'5827'}, faruk);
    await toManager3.arrayBuffer();
    manager = jar(cookiesOf(toManager3), deviceCookie);

    // Expired temporary PIN is refused; admin resets from their own device
    // with password proof only, and the audit names the admin device.
    const reset = await postForm('/office/staff/' + officer2Id + '/pin',
      {own_pin:'5827', password}, manager);
    const resetHtml = await reset.text();
    const resetShown = /class="temporary-pin"[^>]*>([০-৯]{3}) ([০-৯]{3})</.exec(resetHtml);
    const resetTemp = (resetShown[1] + resetShown[2]).replace(/[০-৯]/g,
      d => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
    assert.equal(auditCount('pin_reset', managerId), 1);
    sql("UPDATE vidyanidhi.staff_pins SET expires_at=now()-interval '1 hour' WHERE staff_id=" +
      officer2Id + ';');
    const expired = await postForm('/office/switch',
      {staff_id:officer2Id, pin:resetTemp}, manager);
    assert.equal(expired.status, 401);
    assert.match(await expired.text(), /মেয়াদ শেষ/, 'expired temporary PIN refused');
    const adminLogin = await login('admin@example.test');
    assert.equal(adminLogin.status, 303, 'admin logs in on their own device');
    const admin = jar(adminLogin.cookies);
    const adminReset = await postForm('/office/staff/' + officer2Id + '/pin',
      {password}, admin);
    assert.equal(adminReset.status, 200, 'admin resets with password proof');
    await adminReset.arrayBuffer();
    assert.equal(sql("SELECT target FROM vidyanidhi.audit_events WHERE event_type='pin_reset' " +
      'AND actor_id=' + adminId + ' ORDER BY id DESC LIMIT 1;'),
      'ফারুক আহমেদ · অ্যাডমিনের ডিভাইস');
    const adminSelfPin = await postForm('/office/staff/' + adminId + '/pin',
      {password}, admin);
    await adminSelfPin.arrayBuffer();
    assert.equal(adminSelfPin.status, 403, 'admin never gets a PIN');

    // Auto-lock endpoint on the marked PC parks and returns the PIN panel;
    // logout then clears every parked session on the device.
    const lock = await fetch(origin + '/office/lock', {
      method:'POST', headers:{origin, cookie:manager},
    });
    assert.equal(lock.status, 200);
    assert.equal((await lock.json()).login, '/office/switch?lock=1');
    assert.ok(Number(sql('SELECT count(*) FROM vidyanidhi.office_parked_sessions;')) >= 1,
      'auto-lock parks the officer');
    const panel = await get('/office/switch?lock=1', deviceCookie);
    const panelHtml = await panel.text();
    assert.equal(panel.status, 200, 'switch panel works without a session on the marked PC');
    assert.match(panelHtml, /লক হয়েছে/);
    assert.match(panelHtml, /সুমি আক্তার/);
    assert.doesNotMatch(panelHtml, /অ্যাডমিন এক/, 'admin not on the switch panel');
    assert.match(panelHtml, /পাসওয়ার্ড দিয়ে লগইন করুন/, 'password path stays');
    const relogin = await postForm('/office/switch',
      {staff_id:managerId, pin:'5827'}, deviceCookie);
    await relogin.arrayBuffer();
    assert.equal(relogin.status, 303, 'parked manager returns with PIN');
    manager = jar(cookiesOf(relogin), deviceCookie);
    const logout = await postForm('/logout', {}, manager);
    await logout.arrayBuffer();
    assert.equal(logout.status, 303);
    assert.equal(sql('SELECT count(*) FROM vidyanidhi.office_parked_sessions;'), '0',
      'logout clears all parked sessions on this PC');
  } finally {
    const done = once(app, 'exit');
    app.kill();
    await done;
  }
});
