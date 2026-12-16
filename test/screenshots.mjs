// Synthetic-fixture screenshots for design review. No real member data.
// Usage: node test/screenshots.mjs [output-dir]
// Default output: ~/workspace/your_files/vidyanidhi-review
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import {
  cashbookPage, collectionDeskPage, logoBytes, officeDashboard,
  photoTransferDesktopPage, renderMemberDirectory, workspaceSecurityPolicy,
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
  unassigned: 0, opening_posted: true, incomplete: 4, officers: [], recent: [],
  weekly: [{ day: '2026-12-14', amount: 10000 }, { day: '2026-12-15', amount: 12500 }],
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
  { page: 1, filters: {}, officers: [], operator: {}, accountId: '9', qrKey: '',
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

const pages = new Map([
  ['/dashboard', dashboard], ['/members', members], ['/desk', desk],
  ['/cashbook', cashbook], ['/qr', qr],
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
    ['desktop-1366-dashboard.png', '/dashboard', 1366, 900],
    ['desktop-1366-member.png', '/members', 1366, 900],
    ['desktop-1366-cashbook.png', '/cashbook', 1366, 900],
    ['desktop-1366-officer-switch.png', '/dashboard#officer-switch', 1366, 900],
    ['mobile-360-member.png', '/members', 360, 800],
    ['mobile-390-collection-desk.png', '/desk', 390, 844],
    ['mobile-430-more-menu.png', '/dashboard', 430, 932],
    ['mobile-390-qr-waiting.png', '/qr', 390, 844],
  ];
  for (const [file, path, width, height] of shots) {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.goto(origin + path);
    await page.waitForTimeout(700);
    if (file.includes('officer-switch')) {
      await page.locator('#officer-switch').scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
    }
    if (file.includes('more-menu')) {
      await page.locator('.mobile-more > summary').click();
      await page.waitForTimeout(400);
    }
    if (file.includes('collection-desk')) {
      await page.locator('[data-collection-total]').first().focus();
      await page.waitForTimeout(300);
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
