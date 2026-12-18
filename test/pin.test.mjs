import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adminPinPanel, normalizePin, officerSwitchPanel, pinKeypadHash, pinSetPage,
  pinSwitchPage, staffPinPanel, temporaryPinPage, weakPin, workspaceSecurityPolicy,
} from '../server.mjs';

const roster = [
  {id:'1', name:'অ্যাডমিন এক', email:'admin@example.test', role:'admin', has_photo:false},
  {id:'9', name:'রহিমা খাতুন', email:'manager@example.test', role:'manager', has_photo:false,
    pin_has:true, pin_temporary:false, pin_locked_until:null},
  {id:'7', name:'সুমি আক্তার', email:'officer@example.test', role:'credit_officer', has_photo:false,
    pin_has:true, pin_temporary:true, pin_locked_until:null},
  {id:'8', name:'ফারুক আহমেদ', email:'officer2@example.test', role:'credit_officer', has_photo:false,
    pin_has:true, pin_temporary:false,
    pin_locked_until:new Date(Date.now() + 12 * 60000).toISOString()},
];
const device = {id:'1', label:'অফিস পিসি ১', society_id:'1'};

test('weak PIN rule: same digit, straight run, birth year', () => {
  for (const weak of ['0000', '1111', '9999', '0123', '1234', '6789', '9876', '4321',
    '1900', '1990', '2026', '2099']) {
    assert.equal(weakPin(weak), true, weak + ' is weak');
  }
  for (const strong of ['5827', '7391', '1213', '2468', '1357', '8642']) {
    assert.equal(weakPin(strong), false, strong + ' is allowed');
  }
  assert.equal(normalizePin('৫৮২৭'), '5827', 'Bengali digits normalize');
  assert.equal(normalizePin('৮৪৭ ২৯১'), '847291');
});

test('PIN panel lists only manager and credit officers, lock state on card', () => {
  const panel = officerSwitchPanel(roster, '9', true, device);
  assert.match(panel, /অফিস পিসি ১/);
  assert.match(panel, /রহিমা খাতুন/);
  assert.match(panel, /সুমি আক্তার/);
  assert.doesNotMatch(panel, /অ্যাডমিন এক/, 'admin never in the PIN list');
  assert.match(panel, /href="\/office\/switch\?staff=7"/);
  assert.match(panel, /লক · ১২ মিনিট/, 'locked card shows remaining minutes');
  assert.match(panel, /এখন সক্রিয়/);
  // Unmarked PC keeps the existing shared-PC panel, admin included.
  const unmarked = officerSwitchPanel(roster, '9', true);
  assert.match(unmarked, /অ্যাডমিন এক/);
  assert.match(unmarked, /action="\/logout\?next_email=/);
});

test('switch page: Bengali keypad, dots, password path, CSP hash', () => {
  const page = pinSwitchPage({device, roster:roster.slice(1), selectedId:'7',
    currentId:'9', error:'PIN ভুল · আরও ৪ বার'});
  assert.match(page, /data-pin-form/);
  assert.match(page, /data-pin-length="6"/, 'temporary PIN expects six digits');
  for (const digit of ['১','২','৩','৪','৫','৬','৭','৮','৯','০']) {
    assert.ok(page.includes('>' + digit + '</button>'), 'keypad has ' + digit);
  }
  assert.match(page, /pin-shake/, 'wrong PIN shakes the dots');
  assert.match(page, /PIN ভুল · আরও ৪ বার/);
  assert.match(page, /পাসওয়ার্ড দিয়ে লগইন করুন/, 'JS-off / forgotten-PIN password path');
  assert.match(page, /name="pin"[^>]*inputmode="numeric"/, 'plain field works without JS');
  assert.doesNotMatch(page, /অ্যাডমিন এক/);
  const script = /<script>([\s\S]*?)<\/script>/.exec(page)[1];
  assert.equal(createHash('sha256').update(script).digest('base64'), pinKeypadHash);
  assert.ok(workspaceSecurityPolicy().includes("'sha256-" + pinKeypadHash + "'"),
    'keypad script hash is in the CSP');
  const lockPage = pinSwitchPage({device, roster:roster.slice(1), lockNotice:true});
  assert.match(lockPage, /লক হয়েছে/);
  assert.match(lockPage, /৩ মিনিট/);
});

test('own PIN set page and one-time temporary PIN card', () => {
  const set = pinSetPage({name:'সুমি আক্তার', error:'সহজ PIN চলবে না'});
  assert.match(set, /নিজের ৪ অঙ্কের PIN দিন/);
  assert.match(set, /সহজ PIN চলবে না/);
  assert.match(set, /action="\/office\/pin\/set"/);
  const temp = temporaryPinPage({pin:'847291', staffName:'সুমি আক্তার', backHref:'/office#staff-pin'});
  assert.match(temp, /৮৪৭ ২৯১/, 'grouped Bengali digits');
  assert.match(temp, /একবারই দেখায়, ২৪ ঘণ্টা/);
  assert.match(temp, /দেওয়া হয়েছে/);
});

test('staff PIN panel: marking, own PIN, manager issue forms', () => {
  const unmarkedManager = staffPinPanel({role:'manager', accountId:'9', roster, device:null});
  assert.match(unmarkedManager, /এই পিসিকে অফিস পিসি হিসেবে চিহ্নিত করুন/);
  assert.match(unmarkedManager, /action="\/office\/device\/mark"/);
  assert.equal(staffPinPanel({role:'credit_officer', accountId:'7', roster, device:null}), '',
    'officer sees no PIN panel on an unmarked PC');
  const marked = staffPinPanel({role:'manager', accountId:'9', roster, device});
  assert.match(marked, /আমার PIN/);
  assert.match(marked, /action="\/office\/staff\/7\/pin"/);
  assert.match(marked, /name="own_pin"/, 'manager proves own PIN');
  assert.match(marked, /name="password"/, 'manager proves password too');
  assert.match(marked, /action="\/office\/staff\/8\/pin\/unlock"/, 'locked officer can be unlocked');
  assert.doesNotMatch(marked, /action="\/office\/staff\/9\/pin"/, 'no self-issue');
  assert.doesNotMatch(marked, /অ্যাডমিন এক/, 'admin not in staff PIN list');
  const officer = staffPinPanel({role:'credit_officer', accountId:'7', roster, device});
  assert.match(officer, /অস্থায়ী PIN দেওয়া হয়েছে/);
  assert.doesNotMatch(officer, /\/office\/staff\//, 'officer cannot issue');
  const admin = adminPinPanel(roster.slice(1).map(person => ({...person, enabled:true,
    password_change_required:false, display_name:person.name})), [device]);
  assert.match(admin, /অ্যাডমিন নিজের ডিভাইস থেকে পাসওয়ার্ড দিয়ে দেন/);
  assert.doesNotMatch(admin, /name="own_pin"/, 'admin proof is password only');
  assert.match(admin, /action="\/office\/device\/revoke"/);
});

test('PIN wiring: 3-minute marked lock, draft guard, parked limits', () => {
  const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(source, /OFFICE_IDLE_LOCK_MS = 3 \* 60_000/);
  assert.match(source, /data-office-device/);
  assert.match(source, /action === '\/office\/switch'/, 'draft warning covers PIN switch');
  assert.match(source, /PARKED_MAX = 4/);
  assert.match(source, /interval '10 hours'/, 'parked sessions expire in 10 hours');
  assert.match(source, /interval '24 hours'/, 'temporary PIN expires in 24 hours');
  assert.match(source, /interval '15 minutes'/, 'five failures lock for 15 minutes');
  assert.match(source, /pin_setup_required/, 'temporary PIN cannot reach the desk');
  const css = readFileSync(new URL('../assets/app.css', import.meta.url), 'utf8');
  assert.match(css, /@keyframes pin-shake/);
  assert.match(css, /\.pin-dots span\.is-filled/);
  assert.match(css, /prefers-reduced-motion:reduce\)\{\s*\.pin-shake\{animation:none\}/);
});
