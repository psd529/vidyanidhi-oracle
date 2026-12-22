// Synthetic-fixture screenshots for design review. No real member data.
// Usage: node test/screenshots.mjs [output-dir]
// Default output: ~/workspace/your_files/vidyanidhi-review
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import {
  adminMasterPage, cashbookPage, collectionDeskPage, collectionPage, expensePage, loginPage, logoBytes,
  memberPage, officeDashboard, photoTransferDesktopPage, profileRingPanel,
  renderMemberDirectory, renderWorkspace, workspaceSecurityPolicy,
} from '../server.mjs';

const output = process.argv[2] || join(homedir(), 'workspace/your_files/vidyanidhi-review');
await mkdir(output, { recursive: true });

const session = (html, id = '9', shared = true, email = 'manager@example.com') => html
  .replace('name="office-session" content=""', 'name="office-session" content="' + id + ':1800000"')
  .replace('data-shared-pc=""', 'data-shared-pc="' + (shared ? '1' : '0') + '"')
  .replace('data-lock-email=""', 'data-lock-email="' + email + '"');

const roster = [
  { id: '1', name: 'অ্যাডমিন এক', email: 'admin@example.com', role: 'admin', has_photo: false },
  { id: '9', name: 'ম্যানেজার দুই', email: 'manager@example.com', role: 'manager', has_photo: false },
  { id: '7', name: 'অফিসার তিন', email: 'officer@example.com', role: 'credit_officer', has_photo: false },
];
const dashboard = session(officeDashboard('manager', '2026-12-15', {
  display_name: 'ম্যানেজার দুই', has_photo: false, active_members: 154, collected_members: 42,
  total: '12500', savings_total: '42000', active_loans: 12, outstanding: '86000',
  cash: null, bank: null, pending: 2, new_members: 1, loans: 1, arrears_count: 3,
  unassigned: 0, opening_posted: true, incomplete: 4, expense_pending: 1,
  officers: [
    { name: 'অফিসার তিন', role: 'credit_officer', total: '7500', members: '40' },
    { name: 'অফিসার চার', role: 'credit_officer', total: '5000', members: '32' },
  ], recent: [],
  weekly: [{ day: '2026-12-14', amount: 10000 }, { day: '2026-12-15', amount: 12500 }],
  monthly: [42000, 51000, 48000, 63000, 58000, 72000]
    .map((total, i) => ({ month: '2026-' + String(7 + i).padStart(2, '0') + '-01', total })),
  roster,
}, '9', '', true));
const memberRow = id => ({
  id: String(id), total_count: 3, has_photo: false, full_name: 'পরীক্ষার সদস্য ' + id,
  member_number: 'TEST-' + id, mobile_prefix: '', officer_name: 'অফিসার তিন',
  officer_role: 'credit_officer', officer_id: '7', status: 'active', loan_state: 'regular',
  loan_cycles: 1, installments: 12, paid_installments: 3, late_installments: 0,
  savings_balance: '1000', registered_by: '7',
});
const members = session(renderMemberDirectory([memberRow(1), memberRow(2), memberRow(3)],
  { role: 'manager', canRegister: true, canAssign: true, canCollect: true, canEdit: true, sharedPc: true, photoSync: true },
  { page: 1, filters: {}, officers: [], operator: {}, accountId: '9', qrReady: true,
    tabCounts: { all: 3, regular: 3, overdue: 0, no_loan: 0, incomplete: 0 } }));
const deskRow = (id, name) => ({
  id, assignment_id: String(Number(id) + 10), officer_id: '7', officer_role: 'credit_officer',
  officer_name: 'অফিসার তিন', full_name: name, member_number: 'TEST-' + id, joined_on: null,
  has_photo: false, loan_cycles: 1, due: { number: 1, count: 12, amount: '500' },
  receipt_id: null, entry_source: null, installment_total: '0', savings_total: '0',
  eligible: true, receipt_cycle: null,
});
const desk = session(collectionDeskPage('2026-12-15', {
  display_name: 'অফিসার তিন', has_photo: false, mobile: 0, total: '0', members: 2,
  officers: [{ id: '7', role: 'credit_officer', display_name: 'অফিসার তিন', members: 2 }],
  rows: [deskRow('11', 'পরীক্ষার সদস্য এক'), deskRow('12', 'পরীক্ষার সদস্য দুই')],
}, { role: 'credit_officer', canCollect: true, sharedPc: true }, '7',
{ today: '2026-12-15', officer: '', term: '', device: 'mobile', notice: '' }), '7', true, 'officer@example.com');
const cashbook = session(cashbookPage('2026-12-15', {
  opening: '2000.00', received: '12500.00', paid: '4500.00', closing: '10000.00',
  counted: null, pending: 0, accounts: [], recent: [], more: false,
  debit: '14500.00', credit: '14500.00',
}, 'admin'), '1', true, 'admin@example.com');
const qr = session(photoTransferDesktopPage(
  { kind: 'member', id: '11', expires: Date.now() + 300000, phoneSeen: true }, 'synthetic'),
  '7', true, 'officer@example.com');

const profile = session(renderWorkspace('সদস্য প্রোফাইল — TEST-1', 'members', 'manager',
  '<div class="member-profile"><section class="member-profile-overview">' +
  '<div class="member-identity"><span class="member-photo" aria-hidden="true">প</span>' +
  '<div><h2>পরীক্ষার সদস্য এক</h2><p>ID: <bdi>TEST-1</bdi></p></div></div>' +
  '<div class="profile-overview-main">' +
  profileRingPanel({ paidInstallments: 3, totalInstallments: 12, savingsLabel: '৳১,০০০' }) +
  '<nav class="member-profile-tabs" data-vt="member-profile-tabs" aria-label="সদস্য প্রোফাইল বিভাগ">' +
  '<a href="/profile" aria-current="page">লেনদেন</a><a href="/profile?tab=cycles">ঋণ চক্র</a></nav>' +
  '</div></section></div>', { directory: { action: '' } }));
const collection = session(collectionPage(
  { id: '11', assignment_id: '21', full_name: 'পরীক্ষার সদস্য এক', member_number: 'TEST-11',
    installment_due: '500', fund_due: false, arrears_count: 1,
    loan_remaining: '4500', savings_balance: '1000' }));
const admin = session(adminMasterPage('2026-12-18', {
  display_name: 'অ্যাডমিন এক', has_photo: false, total: 12500, members_collected: 42,
  today_disbursed: 30000, today_disbursed_count: 3, overdue: 4500, outstanding: 86000,
  active_loans: 12, cash: 52000, bank: 12000, insurance_fund: 8750, total_savings: 42000,
  active_members: 154, members: 167, managers: 1, credit_officers: 2, shared_pc: true,
  loan_pending: 1, second_pending: 0, settlement_pending: 1, expense_pending: 1, member_changes: 0,
  closing_pending: 0, closed: false, mobile: 5000, desktop: 7500, unknown: 0,
  setup: { unnamed: 0, unassigned: 0, incomplete: 0, opening_posted: true,
    dps_policy: true, fdr_policy: true, temporary_officers: 0, assigned_unready: 0, holidays: 5 },
  trend: [{ day: '2026-12-17', total: 10000 }, { day: '2026-12-18', total: 12500 }],
  monthly: [{ month: '2026-12-01', total: 12500 }],
  officers: [
    { id: '7', role: 'credit_officer', display_name: 'অফিসার তিন', enabled: true, members: 40, total: 7500, pending: 0 },
    { id: '8', role: 'credit_officer', display_name: 'অফিসার চার', enabled: true, members: 32, total: 2500, pending: 1 },
  ], roster,
  approvals: [
    { kind: 'loan', id: '5', title: 'পরীক্ষার সদস্য এক', amount: '10000', by_name: 'অফিসার তিন',
      at: '2026-12-18T10:30:00+06:00', href: '/loans/review?id=5' },
    { kind: 'settlement', id: '2', title: 'DPS-TEST', amount: '11000', by_name: 'ম্যানেজার দুই',
      at: '2026-12-18T11:00:00+06:00', href: '/reports/term-deposits/settlements' },
    { kind: 'expense', id: '3', title: 'ভাউচার EXP-000003 · ডিসেম্বর ভাড়া', amount: '6000',
      by_name: 'ম্যানেজার দুই', at: '2026-12-18T11:30:00+06:00', href: '/reports/expenses' },
  ],
  live_staff: [
    { id: '9', name: 'ম্যানেজার দুই', role: 'manager', has_photo: false, has_session: true,
      last_source: 'desktop', last_event: 'loan_approved', last_event_at: '2026-12-18T11:05:00+06:00',
      today_total: 7500, timeline: [{ kind: 'staff_signed_in', at: '2026-12-18T09:00:00+06:00' },
        { kind: 'loan_approved', at: '2026-12-18T11:05:00+06:00' }] },
    { id: '7', name: 'অফিসার তিন', role: 'credit_officer', has_photo: false, has_session: true,
      last_source: 'mobile', last_event: 'collection_recorded', last_event_at: '2026-12-18T11:20:00+06:00',
      today_total: 5000, timeline: [{ kind: 'collection_recorded', at: '2026-12-18T11:20:00+06:00' }] },
  ],
}, '1'), '1', true, 'admin@example.com');
const expenses = session(expensePage(
  { cash: '52000', bank: '12000', pending_count: 1, pending_total: '6000', posted_total: '8400',
    rows: [
      { id: '3', entry_day: '2026-12-18', account_code: 'expense_5101_rent', payment_method: 'cash',
        amount: '6000', note: 'ডিসেম্বর ভাড়া', status: 'pending', requested_by: '9',
        requester: 'ম্যানেজার দুই', journal_id: null, reverses_id: null, reversal_reason: null, decision_note: null },
      { id: '2', entry_day: '2026-12-17', account_code: 'expense_5103_electricity', payment_method: 'bank',
        amount: '2400', note: 'বিদ্যুৎ বিল', status: 'posted', requested_by: '9',
        requester: 'ম্যানেজার দুই', journal_id: '44', reverses_id: null, reversal_reason: null, decision_note: null },
    ] },
  'admin', '1', { today: '2026-12-18' }), '1', true, 'admin@example.com');
const register = session(memberPage([], '', true, '', 1, false, 'admin', true, false,
  new URLSearchParams(), false, false, false, 'সদস্যের তথ্য হাতে লিখুন।', '',
  [{ id: '7', username: 'officer@example.com', display_name: 'অফিসার তিন',
     role: 'credit_officer', password_change_required: false }]),
  '1', true, 'admin@example.com');
const login = loginPage('ইমেইল বা পাসওয়ার্ড মেলেনি। আবার চেষ্টা করুন।', '', '', 'manager@example.com');
const pages = new Map([
  ['/dashboard', dashboard], ['/members', members], ['/desk', desk],
  ['/cashbook', cashbook], ['/qr', qr], ['/profile', profile],
  ['/collection', collection], ['/login', login], ['/admin', admin],
  ['/expenses', expenses], ['/register', register],
]);
const assets = new Map([
  ['/assets/app.css', ['text/css', await readFile(new URL('../assets/app.css', import.meta.url))]],
  ['/assets/fonts/noto-sans-bengali-v33.woff2',
    ['font/woff2', await readFile(new URL('../assets/fonts/noto-sans-bengali-v33.woff2', import.meta.url))]],
  ['/assets/vidyanidhi-seal.png', ['image/png', logoBytes]],
  ['/photo-transfer/qr', ['image/png', logoBytes]],
]);
const host = createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (path === '/office/alert-counts') {
    return response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  }
  if (path === '/office/session') {
    return response.writeHead(200, { 'content-type': 'application/json' }).end('{"remaining":1800000}');
  }
  if (path === '/photo-transfer/status') {
    return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      hasFront: false, hasBack: false, ready: false, phoneSeen: true, progress: 50,
      expiresAt: Date.now() + 240000, remaining: 240000,
    }));
  }
  const asset = assets.get(path);
  if (asset) return response.writeHead(200, { 'content-type': asset[0] }).end(asset[1]);
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': workspaceSecurityPolicy(),
  }).end(pages.get(path) || dashboard);
});
await new Promise(resolve => host.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + host.address().port;
const browser = await chromium.launch({ executablePath: process.env.VIDYANIDHI_CHROME || undefined });
try {
  const shots = [
    ['desktop-1366-dashboard-chart.png', '/dashboard', 1366, 900],
    ['desktop-1366-member.png', '/members', 1366, 900],
    ['desktop-1366-profile-ring.png', '/profile', 1366, 900],
    ['desktop-1366-collection.png', '/collection', 1366, 900],
    ['desktop-1366-login.png', '/login', 1366, 900],
    ['desktop-1366-cashbook.png', '/cashbook', 1366, 900],
    ['desktop-1366-officer-switch.png', '/dashboard#officer-switch', 1366, 900],
    ['mobile-360-dashboard-chart.png', '/dashboard', 360, 800],
    ['mobile-360-member.png', '/members', 360, 800],
    ['mobile-360-profile-ring.png', '/profile', 360, 800],
    ['mobile-360-login.png', '/login', 360, 800],
    ['mobile-390-collection-desk.png', '/desk', 390, 844],
    ['mobile-390-member-sheet.png', '/members', 390, 844],
    ['mobile-390-collection.png', '/collection', 390, 844],
    ['mobile-390-profile-ring.png', '/profile', 390, 844],
    ['mobile-430-dashboard-chart.png', '/dashboard', 430, 932],
    ['mobile-430-more-menu.png', '/dashboard', 430, 932],
    ['mobile-430-collection.png', '/collection', 430, 932],
    ['mobile-430-login.png', '/login', 430, 932],
    ['mobile-390-qr-waiting.png', '/qr', 390, 844],
    ['desktop-1366-admin.png', '/admin', 1366, 1100],
    ['mobile-360-admin.png', '/admin', 360, 900],
    ['mobile-430-admin.png', '/admin', 430, 932],
    ['desktop-1366-expenses.png', '/expenses', 1366, 1000],
    ['mobile-360-expenses.png', '/expenses', 360, 900],
    ['mobile-390-expenses.png', '/expenses', 390, 900],
    ['mobile-430-expenses.png', '/expenses', 430, 932],
    ['desktop-1366-register.png', '/register', 1366, 1000],
    ['mobile-360-register.png', '/register', 360, 900],
    ['mobile-390-register.png', '/register', 390, 900],
    ['mobile-430-register.png', '/register', 430, 932],
    ['mobile-390-admin.png', '/admin', 390, 900],
  ];
  for (const [file, path, width, height] of shots) {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.goto(origin + path);
    await page.waitForTimeout(700);
    if (file.includes('dashboard-chart')) {
      await page.locator('.insight-chart').first().scrollIntoViewIfNeeded();
      await page.waitForTimeout(1000); // tracer rides 900ms
    }
    if (file.includes('officer-switch')) {
      await page.locator('#officer-switch').scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
    }
    if (file.includes('more-menu')) {
      await page.locator('.mobile-more > summary').click();
      await page.waitForTimeout(400);
    }
    if (file.includes('member-sheet')) {
      await page.locator('.collect-sheet-open').first().click();
      await page.waitForTimeout(500);
    }
    if (file.includes('collection') && !file.includes('desk')) {
      await page.locator('#amount').fill('১২৫০');
      await page.waitForTimeout(500);
    }
    if (file.includes('collection-desk')) {
      await page.locator('[data-collection-total]').first().focus();
      await page.waitForTimeout(300);
    }
    if (file.includes('expenses')) {
      if (!(await page.locator('.expense-entry').evaluate(d => d.open))) await page.locator('.expense-entry summary').click();
      await page.locator('#expense-amount').fill('৬০০০');
      await page.locator('.expense-entry').scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
    }
    if (file.includes('register')) {
      await page.evaluate(() => {
        const form = document.querySelector('form.member-registration');
        for (const d of document.querySelectorAll('details')) d.open = d.contains(form);
        form?.scrollIntoView();
      });
      await page.waitForTimeout(400);
    }
    if (file.includes('cashbook')) {
      await page.locator('#counted-cash').fill('৯৮০০');
      await page.waitForTimeout(400);
    }
    await page.screenshot({ path: join(output, file) });
    console.log(file, width + 'px', path);
    await page.close();
  }
} finally {
  await browser.close();
  await new Promise(resolve => host.close(resolve));
}
