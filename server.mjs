import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { promisify } from 'node:util';

const deriveKey = promisify(scrypt);
const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const sessions = new Map();
const sessionAgeSeconds = 1800;
const cookieName = '__Host-vidyanidhi';
const cookieFlags = '; Path=/; HttpOnly; Secure; SameSite=Strict';
const loginError = 'ইমেইল বা পাসওয়ার্ড সঠিক নয়।';
const databaseUnavailable = 'এখন লগইন করা যাচ্ছে না। পরে আবার চেষ্টা করুন।';
const singleSociety = '(SELECT min(id) FROM vidyanidhi.societies HAVING count(*) = 1)';
let attemptWindow = 0;
let attempts = 0;
let checksInProgress = 0;

function query(sql) {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/psql', [
      '-X', '-w', '-A', '-t', '-q', '-h', '/var/run/postgresql',
      '-U', 'vidyanidhi', '-d', 'vidyanidhi', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose',
    ], { timeout: 2000 }, (error, stdout, stderr) => {
      if (error) {
        error.databaseCode = /ERROR:\s+([0-9A-Z]{5}):/.exec(stderr)?.[1];
        reject(error);
      }
      else resolve(stdout.trim());
    });
    child.stdin.on('error', reject);
    child.stdin.end(sql + '\n');
  });
}

function validEmail(email) {
  return Boolean(email && email.length <= 254 && /^[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/.test(email));
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const digest = await deriveKey(password, salt, 64, scryptOptions);
  return ['scrypt', 32768, 8, 3, salt.toString('hex'), digest.toString('hex')].join('$');
}

async function verifyPassword(password, storedHash) {
  const match = /^scrypt\$32768\$8\$3\$([0-9a-f]{32})\$([0-9a-f]{128})$/.exec(storedHash ?? '');
  const salt = match ? Buffer.from(match[1], 'hex') : Buffer.alloc(16);
  const expected = match ? Buffer.from(match[2], 'hex') : Buffer.alloc(64);
  const computed = await deriveKey(password, salt, 64, scryptOptions);
  return timingSafeEqual(computed, expected) && Boolean(match);
}

function render(content) {
  return '<!doctype html><html lang="bn"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>বিদ্যানিধি</title>' + favicon + '<style>' +
    ':root{font-family:"Noto Sans Bengali",system-ui,sans-serif;color:#18352d;background:#edf4ef}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:1rem}main{width:min(100%,27rem);background:#fff;border:1px solid #d3e2d8;padding:2rem;border-radius:1rem}h1{margin:0 0 .3rem;font-size:2rem}h2{font-size:1.15rem;margin:0 0 1.4rem;font-weight:500}label{display:block;margin:.9rem 0 .3rem;font-weight:600}input,button{width:100%;font:inherit;min-height:2.8rem;padding:.6rem .8rem;border:1px solid #799487;border-radius:.4rem}button{margin-top:1.25rem;color:white;background:#174d3a;cursor:pointer}input:focus-visible,button:focus-visible{outline:3px solid #217854;outline-offset:3px}p[role=alert]{color:#a12525}@media print{.screen-motto{display:none}}</style><main><p class="screen-motto">' + motto + '</p><h1>বিদ্যানিধি</h1>' + content + '</main></html>';
}

// Original public logo from psd529/bidyanidhi-shobhano-epro-237d929e at 7104d93.
const logoBytes = Buffer.from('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', 'base64');
const logoPath = '/assets/vidyanidhi-logo.webp';
const favicon = '<link rel="icon" type="image/webp" href="' + logoPath + '">';
const motto = 'শ্রীশ্রী গুরু-গৌরাঙ্গ জয়তঃ';

const societyName = 'বিদ্যানিধি ঋণদান ও সমবায় সমিতি লিমিটেড';

function renderAuth(content) {
  return `<!doctype html>
<html lang="bn">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${societyName}</title>
  ${favicon}
  <style>
    :root {
      font-family: "Noto Sans Bengali", "Nirmala UI", system-ui, sans-serif;
      color: #1d2540;
      background: #0d142b;
      line-height: 1.55;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: clamp(1rem, 4vw, 3rem);
      background:
        radial-gradient(ellipse at 8% 2%, #552939 0%, transparent 48%),
        radial-gradient(ellipse at 93% 2%, #382667 0%, transparent 46%),
        #0d142b;
    }
    main {
      width: min(100%, 61rem);
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, .94fr);
      align-items: stretch;
      border: 1px solid #ffffff2e;
      border-radius: 1.55rem;
      overflow: hidden;
      box-shadow: 0 1.5rem 5rem #05071485;
      background: #172137;
    }
    header {
      display: flex;
      flex-direction: column;
      justify-content: center;
      padding: clamp(2rem, 5vw, 4rem);
      color: #f8f5ff;
      background: radial-gradient(ellipse at 3% 0%, #67405988, transparent 58%),
                  linear-gradient(152deg, #202944, #131d33 74%);
    }
    .mark {
      display: block; width: clamp(6rem, 15vw, 8rem); height: auto;
      aspect-ratio: 1; object-fit: contain; background: #fff; padding: .55rem;
      margin-bottom: 1.15rem; border-radius: 1.15rem; box-shadow: 0 .6rem 2rem #060e2a82;
    }
    .invocation { margin: 0 0 .55rem; color: #f0beae; font-size: .95rem; }
    h1 { margin: 0; max-width: 18ch; font-size: clamp(1.65rem, 3.05vw, 2.7rem); line-height: 1.3; }
    section { padding: clamp(1.75rem, 4.7vw, 3.4rem); background: #fffdfb; }
    h2 { margin: 0; font-size: clamp(1.45rem, 2.2vw, 1.85rem); line-height: 1.35; }
    p { margin: .5rem 0 1.2rem; color: #545b70; }
    label { display: block; margin: 1rem 0 .35rem; font-weight: 650; }
    input, select, button { width: 100%; min-height: 3.05rem; border-radius: .65rem; font: inherit; }
    input, select { padding: .6rem .8rem; border: 1px solid #9ca5bc; color: inherit; background: white; }
    input:focus-visible, select:focus-visible, button:focus-visible { outline: 3px solid #6041c2; outline-offset: 3px; }
    button { margin-top: 1.25rem; padding: .65rem 1rem; border: 0; background: #253451; color: white; font-weight: 700; cursor: pointer; }
    button:hover { background: #36496d; }
    p[role="alert"] { color: #922536; }
    a { color: #3f3380; }
    h3 { margin-bottom: .35rem; }
    ul { padding-inline-start: 1.2rem; overflow-wrap: anywhere; }
    #password-rule { margin: .35rem 0 0; font-size: .88rem; }
    @media print { .invocation { display: none; } }
    @media (max-width: 650px) {
      main { grid-template-columns: minmax(0, 1fr); max-width: 31rem; }
      header { padding: 1.5rem 1.75rem; }
      .mark { width: 5.5rem; margin-bottom: .8rem; }
      h1 { max-width: none; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <img class="mark" src="${logoPath}" alt="" width="96" height="96">
      <p class="invocation">${motto}</p>
      <h1>${societyName}</h1>
    </header>
    <section aria-labelledby="auth-heading">${content}</section>
  </main>
</body>
</html>`;
}

const officeNavigation = [
  ['office', '/office', 'অফিস ডেস্ক'],
  ['members', '/members', 'সদস্য'],
  ['loans', '/loans', 'ঋণ আবেদন'],
  ['reports', '/reports/daily', 'দৈনিক আদায়'],
  ['cashbook', '/reports/cashbook', 'ক্যাশবুক'],
  ['audit', '/reports/audit', 'অডিট লগ'],
  ['officers', '/admin/officers', 'অফিসার অ্যাকাউন্ট'],
];
const officeRoles = { admin: 'অ্যাডমিন', manager: 'ম্যানেজার', credit_officer: 'ক্রেডিট অফিসার' };

function officeLinks(role) {
  return officeNavigation.filter(([key]) => {
    if (key === 'officers') return role === 'admin';
    if (key === 'cashbook' || key === 'audit') return role === 'admin' || role === 'manager';
    return true;
  });
}

function renderWorkspace(title, active, role, content) {
  const printable = ['reports', 'cashbook', 'audit'].includes(active);
  const reportActions = printable ? '<div class="report-actions"><button id="print-page" type="button">প্রিন্ট / PDF</button></div>' : '';
  const links = officeLinks(role).map(([key, href, label]) =>
    '<a href="' + href + '"' + (active === key ? ' aria-current="page"' : '') + '>' + label + '</a>').join('');
  return `<!doctype html>
<html lang="bn">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} | বিদ্যানিধি</title>
  ${favicon}
  <style>
    :root {
      color-scheme: light;
      font: 100%/1.55 "Noto Sans Bengali", "Nirmala UI", system-ui, sans-serif;
      color: #19243b;
      background: #f3f5fa;
      --navy: #17243e; --ink: #19243b; --muted: #525c70;
      --line: #d8deeb; --paper: #fff; --primary: #283b63;
      --ring: #6848cf; --soft: #e9eef9; --link: #3d3182;
    }
    * { box-sizing: border-box; }
    body { margin: 0; min-block-size: 100vh; }
    a { color: var(--link); text-underline-offset: .21em; }
    :focus-visible { outline: 3px solid var(--ring); outline-offset: 3px; }
    .skip { position: absolute; z-index: 3; inset: .5rem auto auto .5rem; background: #fff; padding: .6rem 1rem; }
    .skip:not(:focus) { transform: translateY(-150%); }
    .topbar {
      background: var(--navy); color: #fff; padding: 1rem clamp(1rem, 4vw, 3rem);
      display: flex; align-items: center; justify-content: space-between; gap: .75rem 1.25rem; flex-wrap: wrap;
    }
    .brand { color: inherit; font-weight: 700; text-decoration: none; display: flex; gap: .75rem; align-items: center; }
    .brand-mark {
      display: block; flex: 0 0 2.75rem; inline-size: 2.75rem; block-size: 2.75rem;
      border-radius: .55rem; background: #fff; object-fit: contain; padding: .22rem;
    }
    .session { display: flex; align-items: center; gap: .9rem; font-size: .9rem; }
    .session form { margin: 0; }
    .session button { margin: 0; min-height: 2.25rem; background: transparent; border: 1px solid #a3b0c9; }
    .workspace { display: grid; grid-template-columns: minmax(10rem, 14rem) minmax(0, 64rem); gap: clamp(1rem, 3vw, 2.5rem); width: min(100%, 85rem); margin: auto; padding: clamp(1rem, 3vw, 2.5rem); align-items: start; }
    .nav { display: grid; gap: .35rem; padding: .65rem; border: 1px solid var(--line); border-radius: .85rem; background: var(--paper); }
    .nav a { display: block; padding: .65rem .75rem; border-radius: .45rem; color: var(--ink); text-decoration: none; }
    .nav a:hover, .nav a[aria-current="page"] { background: var(--soft); }
    .nav a[aria-current="page"] { font-weight: 700; box-shadow: inset 3px 0 #54439c; }
    main { min-inline-size: 0; }
    h1 { font-size: clamp(1.65rem, 3vw, 2.25rem); line-height: 1.3; margin: 0 0 1rem; }
    h2, h3 { line-height: 1.4; margin: 1.25rem 0 .5rem; }
    .surface { background: var(--paper); border: 1px solid var(--line); border-radius: .95rem; padding: clamp(1rem, 3vw, 2rem); overflow-wrap: anywhere; }
    p { margin: 0 0 .85rem; }
    form { max-inline-size: 34rem; margin-block: 0 1.2rem; }
    label { display: block; margin: .7rem 0 .3rem; font-weight: 650; }
    input, select, textarea, button { font: inherit; min-height: 2.8rem; border-radius: .55rem; }
    input, select, textarea {
      inline-size: 100%; padding: .5rem .65rem; border: 1px solid #8792aa;
      color: inherit; background: #fff;
    }
    button { margin-top: .85rem; padding: .45rem .85rem; border: 0; background: var(--primary); color: white; font-weight: 700; cursor: pointer; }
    button:hover { background: #3c527e; }
    ul { padding-inline-start: 1.3rem; }
    ul li + li { margin-block-start: .45rem; }
    .items { list-style: none; padding: 0; }
    .items li { border-block-end: 1px solid var(--line); padding: .7rem 0; }
    .member-meta { color: var(--muted); margin-inline-end: .55rem; }
    .items a { margin-inline-start: .55rem; }
    details { margin-block: 1rem; padding: .65rem 0; border-block-start: 1px solid var(--line); }
    summary { cursor: pointer; font-weight: 650; color: var(--link); }
    [role="alert"], [role="status"] { padding: .7rem .85rem; border-radius: .45rem; }
    [role="alert"] { color: #852537; background: #fff0f2; }
    [role="status"] { color: #18563a; background: #eaf7f0; }
    .quick { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr)); gap: .8rem; list-style: none; padding: 0; margin: 0; }
    .quick li + li { margin: 0; }
    .quick a { display: block; padding: 1rem; border-radius: .6rem; border: 1px solid var(--line); background: #f9faff; font-weight: 700; }
    .metric { padding: .85rem 1rem; border-radius: .65rem; background: var(--soft); margin-bottom: 1.2rem; }
    .metric strong { display: block; font-size: clamp(1.4rem, 4vw, 2rem); font-variant-numeric: tabular-nums; }
    .metric p { margin: 0; }
    .ledger-summary { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,10rem),1fr)); gap: .7rem; }
    .ledger-summary div { background: var(--soft); border-radius: .6rem; padding: .65rem .85rem; }
    .ledger-summary dd { margin: .2rem 0 0; font-weight: 700; font-variant-numeric: tabular-nums; }
    .table-scroll { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; text-align: start; }
    th, td { padding: .55rem; text-align: start; border-block-end: 1px solid var(--line); }
    thead, tfoot { background: #f0f3fa; }
    .amount { text-align: end; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .report-actions { display: flex; justify-content: flex-end; margin-bottom: 1rem; }
    .screen-motto { display: block; margin-bottom: .15rem; font-size: .75em; font-weight: 500; }
    .desk-date { color: #4c5872; margin: 0 0 1rem; }
    .desk-cards { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,12rem),1fr)); gap: .75rem; }
    .desk-card { display: grid; gap: .3rem; padding: 1rem; border: 1px solid var(--line);
      background: var(--soft); border-radius: .7rem; color: var(--ink); text-decoration: none; }
    .desk-card:hover { border-color: #6256a0; }
    .desk-card strong { font-size: clamp(1.3rem,3vw,1.8rem); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
    .desk-card span:last-child { color: #413583; font-size: .88rem; }
    @media print {
      @page { margin: 14mm; }
      body,.topbar { color: #000; background: #fff; }
      .skip,.session,.nav,.report-actions,form,button { display: none !important; }
      .topbar { padding: 0 0 .7rem; border-bottom: 2px solid #000; justify-content: flex-start; }
      .screen-motto { display: none; }
      .workspace,.surface { display: block; padding: 0; margin: .7rem 0 0; width: 100%; border: 0; box-shadow: none; }
      .table-scroll { overflow: visible; }
      table { overflow-wrap: anywhere; }
      tr { break-inside: avoid; }
      h1,h2,h3 { break-after: avoid; }
      a { color: inherit; text-decoration: none; }
    }
    @media (max-width: 720px) {
      .workspace { grid-template-columns: minmax(0,1fr); }
      .nav { display: flex; flex-wrap: wrap; gap: .2rem .35rem; }
      .nav a { padding: .5rem .6rem; }
      .brand { font-size: .9rem; }
    }
  </style>
</head>
<body>
  <a class="skip" href="#main-content">মূল অংশে যান</a>
  <header class="topbar">
    <a class="brand" href="/office"><img class="brand-mark" src="${logoPath}" alt="" width="44" height="44"><span><small class="screen-motto">${motto}</small>${societyName}</span></a>
    <div class="session"><span>${officeRoles[role]}</span><form method="post" action="/logout"><button type="submit">লগ আউট</button></form></div>
  </header>
  <div class="workspace">
    <nav class="nav" aria-label="অফিসের বিভাগ">${links}</nav>
    <main id="main-content"><h1>${title}</h1>${reportActions}<div class="surface">${content}</div></main>
  </div>
  ${printable ? '<script>' + printAction + '</script>' : ''}
</body>
</html>`;
}

function officeDashboard(role, date, summary) {
  const currency = new Intl.NumberFormat('en-BD', {minimumFractionDigits: 2, maximumFractionDigits: 2});
  const cards = [
    [role === 'credit_officer' ? 'আজকের আমার আদায়' : 'আজকের মোট আদায়',
      '৳' + currency.format(summary.total), '/reports/daily', 'আদায় দেখুন'],
    ['পোস্টের অপেক্ষায় রসিদ', summary.pending, '/reports/daily', 'দৈনিক রিপোর্ট দেখুন'],
  ];
  if (role === 'manager') cards.push(['পর্যালোচনার অপেক্ষায় ঋণ', summary.loans, '/loans', 'আবেদন দেখুন']);
  return renderWorkspace('অফিস ডেস্ক', 'office', role,
    '<p class="desk-date">হিসাবের তারিখ <time datetime="' + date + '">' + date + '</time></p>' +
    '<div class="desk-cards">' + cards.map(([label, value, href, action]) =>
      '<a class="desk-card" href="' + href + '"><span>' + label + '</span><strong>' + escapeHtml(value) +
      '</strong><span>' + action + '</span></a>').join('') + '</div>');
}

async function officeSummary(session, date) {
  return JSON.parse(await query([
    'WITH actor AS (SELECT id, society_id, role FROM vidyanidhi.staff_accounts',
    'WHERE id = ' + session.accountId + ' AND enabled AND NOT password_change_required AND society_id = ' + singleSociety + ')',
    "SELECT json_build_object('total', coalesce(sum(c.amount_bdt)::text, '0.00'),",
    "'pending', count(c.id) FILTER (WHERE NOT EXISTS (SELECT 1 FROM vidyanidhi.journal_entries j",
    'WHERE j.society_id = c.society_id AND j.collection_id = c.id AND j.posted_at IS NOT NULL)),',
    "'loans', (SELECT count(*) FROM actor JOIN vidyanidhi.loan_applications l USING (society_id)",
    "WHERE actor.role = 'manager' AND l.decision IS NULL))",
    'FROM actor JOIN vidyanidhi.member_assignments a USING (society_id)',
    'JOIN vidyanidhi.member_collections c ON c.society_id = a.society_id AND c.assignment_id = a.id',
    "WHERE (actor.role IN ('admin','manager') OR (actor.role = 'credit_officer' AND a.officer_id = actor.id))",
    "AND c.recorded_at >= ('" + date + "'::timestamp AT TIME ZONE 'Asia/Dhaka')",
    "AND c.recorded_at < (('" + date + "'::date + 1)::timestamp AT TIME ZONE 'Asia/Dhaka');",
  ].join(' ')));
}

function loginPage(error = '') {
  return renderAuth('<h2 id="auth-heading">কর্মকর্তা লগইন</h2><p>শুধু সমিতির অনুমোদিত কর্মকর্তাদের জন্য।</p>' + (error ? '<p role="alert">' + error + '</p>' : '') +
    '<form method="post" action="/login">' +
    '<label for="email">অফিসের ইমেইল</label><input id="email" name="email" type="email" autocomplete="username" maxlength="254" required>' +
    '<label for="password">পাসওয়ার্ড</label><input id="password" name="password" type="password" autocomplete="current-password" maxlength="256" required>' +
    '<button type="submit">প্রবেশ করুন</button></form>');
}

function send(response, status, body, contentType = 'text/html; charset=utf-8') {
  response.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; script-src 'sha256-" + printActionHash + "'",
    'X-Content-Type-Options': 'nosniff',
  }).end(body);
}

function redirect(response, location) {
  response.writeHead(303, { Location: location, 'Cache-Control': 'no-store' }).end();
}

function sameOrigin(request) {
  try {
    const origin = new URL(request.headers.origin);
    return (origin.protocol === 'https:' || origin.protocol === 'http:') && origin.host === request.headers.host;
  } catch {
    return false;
  }
}

function passwordPage(error = '') {
  return renderAuth('<h2 id="auth-heading">নতুন পাসওয়ার্ড সেট করুন</h2>' +
    '<p>প্রথমবার অফিস ডেস্কে প্রবেশের আগে অস্থায়ী পাসওয়ার্ড বদলান।</p>' +
    (error ? '<p role="alert">' + error + '</p>' : '') +
    '<form method="post" action="/password/change">' +
    '<label for="current">অস্থায়ী পাসওয়ার্ড</label><input id="current" name="current" type="password" autocomplete="current-password" maxlength="256" required>' +
    '<label for="new">নতুন পাসওয়ার্ড</label><input id="new" name="new" type="password" autocomplete="new-password" minlength="14" maxlength="256" required aria-describedby="password-rule">' +
    '<p id="password-rule">অন্তত ১৪ অক্ষর দিন।</p>' +
    '<label for="confirm">নতুন পাসওয়ার্ড আবার লিখুন</label><input id="confirm" name="confirm" type="password" autocomplete="new-password" maxlength="256" required>' +
    '<button type="submit">পাসওয়ার্ড বদলান</button></form>');
}

function isFormPost(request) {
  return sameOrigin(request) && request.headers['content-type']?.split(';')[0] === 'application/x-www-form-urlencoded';
}

async function readForm(request) {
  let body = '';
  let tooLarge = false;
  for await (const chunk of request.setEncoding('utf8')) {
    if (!tooLarge && body.length + chunk.length <= 4096) body += chunk;
    else tooLarge = true;
  }
  return tooLarge ? null : new URLSearchParams(body);
}

async function changeTemporaryPassword(request, response) {
  const token = sessionToken(request);
  const session = sessions.get(token);
  if (!session || session.expiresAt <= Date.now()) return redirect(response, '/login');
  if (!session.temporary) return redirect(response, '/office');
  const accountFilter = ' WHERE enabled AND password_change_required AND id = ' +
    session.accountId + ' AND society_id = ' + singleSociety;
  const currentHash = await query('SELECT password_hash FROM vidyanidhi.staff_accounts' + accountFilter + ';');
  if (!currentHash) {
    sessions.delete(token);
    return redirect(response, '/login');
  }
  if (request.method === 'GET') return send(response, 200, passwordPage());
  if (!isFormPost(request)) return send(response, 403, passwordPage(databaseUnavailable));
  if (checksInProgress >= 2 || (session.changeAttempts ?? 0) >= 5) {
    return send(response, 429, passwordPage('অনেকবার চেষ্টা করা হয়েছে। প্রয়োজন হলে আবার লগইন করুন।'));
  }
  session.changeAttempts = (session.changeAttempts ?? 0) + 1;
  checksInProgress++;
  try {
    const fields = await readForm(request);
    if (!fields) return send(response, 413, passwordPage('পাসওয়ার্ডটি অনেক বড়।'));
    const current = fields.get('current');
    const next = fields.get('new');
    if (!current || Buffer.byteLength(current) > 256 || !next || [...next].length < 14 ||
        Buffer.byteLength(next) > 256 || next !== fields.get('confirm') || next === current) {
      return send(response, 400, passwordPage('নতুন, আলাদা পাসওয়ার্ড দিন এবং একইভাবে আবার লিখুন।'));
    }
    if (!(await verifyPassword(current, currentHash))) {
      return send(response, 401, passwordPage('অস্থায়ী পাসওয়ার্ডটি সঠিক নয়।'));
    }

    const nextHash = await hashPassword(next);
    // Both hashes are constrained to the scrypt format before interpolation.
    const changed = await query("UPDATE vidyanidhi.staff_accounts SET password_hash = '" + nextHash +
      "', password_change_required = false" + accountFilter + " AND password_hash = '" + currentHash + "' RETURNING id;");
    if (!changed) return send(response, 409, passwordPage('অ্যাকাউন্টটি বদলেছে। আবার লগইন করুন।'));
    for (const [activeToken, activeSession] of sessions) {
      if (activeSession.accountId === session.accountId) sessions.delete(activeToken);
    }
    response.setHeader('Set-Cookie', cookieName + '=' + cookieFlags + '; Max-Age=0');
    return redirect(response, '/login');
  } finally {
    checksInProgress--;
  }
}

async function login(request, response) {
  if (!isFormPost(request)) {
    return send(response, 403, loginPage(databaseUnavailable));
  }
  const now = Date.now();
  if (now - attemptWindow >= 60000) {
    attemptWindow = now;
    attempts = 0;
  }
  if (attempts >= 30 || checksInProgress >= 2) {
    response.setHeader('Retry-After', '60');
    return send(response, 429, loginPage('অনেকবার চেষ্টা করা হয়েছে। একটু পরে আবার চেষ্টা করুন।'));
  }
  attempts++;
  checksInProgress++;
  try {
    const fields = await readForm(request);
    if (!fields) return send(response, 413, loginPage(loginError));
    const email = fields.get('email')?.trim().toLowerCase();
    const password = fields.get('password');
    if (!validEmail(email) ||
        !password || Buffer.byteLength(password) > 256) return send(response, 400, loginPage(loginError));

    // The email has been restricted to SQL-literal-safe alphabets above.
    const [accountId, hash, changeRequired] = (await query(
      "SELECT id, password_hash, password_change_required FROM vidyanidhi.staff_accounts WHERE enabled AND society_id = " + singleSociety + " AND username = '" + email + "';"
    )).split('|');
    if (!(await verifyPassword(password, hash))) return send(response, 401, loginPage(loginError));

    if (sessions.size >= 1000) return send(response, 503, loginPage(databaseUnavailable));
    const token = randomBytes(32).toString('hex');
    const temporary = changeRequired === 't';
    sessions.set(token, { accountId, temporary, expiresAt: Date.now() + sessionAgeSeconds * 1000 });
    response.setHeader('Set-Cookie', cookieName + '=' + token + cookieFlags + '; Max-Age=' + sessionAgeSeconds);
    return redirect(response, temporary ? '/password/change' : '/office');
  } finally {
    checksInProgress--;
  }
}

setInterval(() => {
  for (const [token, session] of sessions) {
    if (session.expiresAt <= Date.now()) sessions.delete(token);
  }
}, 60000).unref();

function sessionToken(request) {
  return /(?:^|;\s*)__Host-vidyanidhi=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie ?? '')?.[1];
}

const assignableRoles = { manager: 'ম্যানেজার', credit_officer: 'ক্রেডিট অফিসার' };

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function activeSession(request) {
  const token = sessionToken(request);
  const session = sessions.get(token);
  if (session?.expiresAt > Date.now()) return session;
  sessions.delete(token);
  return null;
}

async function officerAccess(session) {
  const record = await query('SELECT role, password_change_required FROM vidyanidhi.staff_accounts WHERE enabled AND id = ' +
    session.accountId + ' AND society_id = ' + singleSociety + ';');
  const [role, changeRequired] = record.split('|');
  return role ? { role, temporary: changeRequired === 't' } : null;
}

function officerPanel({ error = '', created = '', password = '', accounts = [] } = {}) {
  const form = '<form method="post" action="/admin/officers" autocomplete="off">' +
    '<label for="office-email">অফিসারের ইমেইল</label><input id="office-email" name="email" type="email" maxlength="254" required>' +
    '<label for="role">ভূমিকা</label><select id="role" name="role" required><option value="">ভূমিকা বেছে নিন</option>' +
    '<option value="manager">ম্যানেজার</option><option value="credit_officer">ক্রেডিট অফিসার</option></select>' +
    '<button type="submit">অ্যাকাউন্ট তৈরি করুন</button></form>';
  const confirmation = created ? '<p role="status">অ্যাকাউন্ট তৈরি হয়েছে: <strong>' + escapeHtml(created) + '</strong></p>' +
    '<label for="temporary-password">একবার দেখানো অস্থায়ী পাসওয়ার্ড</label><input id="temporary-password" value="' +
    escapeHtml(password) + '" readonly autocomplete="off" spellcheck="false"><p>নিরাপদভাবে অফিসারকে দিন। প্রথমবার ঢুকে তিনি এটি বদলাবেন।</p>' : '';
  const roster = accounts.length ? '<h3>সাম্প্রতিক অ্যাকাউন্ট</h3><ul>' + accounts.map(account => '<li>' +
    escapeHtml(account.email) + ' · ' + escapeHtml(assignableRoles[account.role]) + '</li>').join('') + '</ul>' : '';
  return renderWorkspace('অফিসার অ্যাকাউন্ট', 'officers', 'admin',
    (error ? '<p role="alert">' + error + '</p>' : '') + confirmation +
    (created ? '<p><a href="/admin/officers">আরেকটি অ্যাকাউন্ট তৈরি করুন</a></p>' : form + roster));
}

async function adminOfficers(request, response) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (access.role !== 'admin') return send(response, 403, render('<p>এই কাজ শুধু অ্যাডমিন করতে পারবেন।</p>'));

  if (request.method === 'GET') {
    const accounts = JSON.parse(await query(
      "SELECT coalesce(json_agg(recent), '[]'::json) FROM (" +
      "SELECT username AS email, role FROM vidyanidhi.staff_accounts WHERE society_id = " + singleSociety +
      " AND role IN ('manager','credit_officer') ORDER BY id DESC LIMIT 12) AS recent;"
    ));
    return send(response, 200, officerPanel({ accounts }));
  }
  if (!isFormPost(request)) return send(response, 403, officerPanel({ error: 'অনুমোদন যাচাই করা যায়নি।' }));
  if (checksInProgress >= 2) return send(response, 429, officerPanel({ error: 'একটু পরে আবার চেষ্টা করুন।' }));
  checksInProgress++;
  try {
    const fields = await readForm(request);
    if (!fields) return send(response, 413, officerPanel({ error: 'ফর্মের তথ্য অনেক বড়।' }));
    const email = fields.get('email')?.trim().toLowerCase();
    const role = fields.get('role');
    if (!validEmail(email) || !Object.hasOwn(assignableRoles, role)) {
      return send(response, 400, officerPanel({ error: 'সঠিক ইমেইল ও ভূমিকা দিন।' }));
    }
    const temporary = randomBytes(20).toString('base64url');
    const hash = await hashPassword(temporary);

    // Validate the creating administrator again within the write and lock that account for the statement.
    const outcome = await query(
      "WITH actor AS MATERIALIZED (SELECT society_id FROM vidyanidhi.staff_accounts WHERE id = " + session.accountId +
      " AND enabled AND role = 'admin' AND NOT password_change_required AND society_id = " + singleSociety + " FOR SHARE), " +
      "created AS (INSERT INTO vidyanidhi.staff_accounts(society_id, username, role, password_hash, enabled, password_change_required) " +
      "SELECT society_id, '" + email + "', '" + role + "', '" + hash + "', true, true FROM actor " +
      "ON CONFLICT (society_id, username) DO NOTHING RETURNING id) " +
      "SELECT CASE WHEN EXISTS(SELECT 1 FROM created) THEN 'created' " +
      "WHEN EXISTS(SELECT 1 FROM actor) THEN 'duplicate' ELSE 'forbidden' END;"
    );
    if (outcome === 'forbidden') return send(response, 403, render('<p>অ্যাডমিনের অনুমতি যাচাই করা যায়নি।</p>'));
    if (outcome === 'duplicate') return send(response, 409, officerPanel({ error: 'এই ইমেইলে ইতিমধ্যে অ্যাকাউন্ট আছে।' }));
    return send(response, 201, officerPanel({ created: email, password: temporary }));
  } finally {
    checksInProgress--;
  }
}


function sqlText(value) {
  return "convert_from(decode('" + Buffer.from(value).toString('base64') + "','base64'),'UTF8')";
}

function memberPage(rows, term, canCreate, error = '', page = 1, canCollect = false) {
  const list = rows.slice(0, 50).map(row => '<li><bdi class="member-meta">' + escapeHtml(row.member_number) + '</bdi> <strong>' +
    escapeHtml(row.full_name) + '</strong>' +
    (canCreate ? ' <a href="/members/assignment?id=' + escapeHtml(row.id) + '">দায়িত্ব বণ্টন</a>' : '') +
    (canCollect ? ' <a href="/members/collection?id=' + escapeHtml(row.id) + '">আদায় নিন</a>' : '') + ' <a href="/members/savings?id=' + escapeHtml(row.id) + '">সঞ্চয়</a>' +
    (canCreate || canCollect ? ' <a href="/loans/new?id=' + escapeHtml(row.id) + '">ঋণ আবেদন</a>' : '') + '</li>').join('');
  const createForm = canCreate ? '<details' + (error ? ' open' : '') + '><summary>নতুন সদস্য যোগ করুন</summary><form action="/members" method="post">' +
    '<label for="member-number">সদস্য নম্বর</label><input id="member-number" name="number" maxlength="32" required>' +
    '<label for="member-name">পূর্ণ নাম</label><input id="member-name" name="name" maxlength="100" required>' +
    '<button type="submit">সদস্য যোগ করুন</button></form></details>' : '';
  const role = canCreate ? 'admin' : canCollect ? 'credit_officer' : 'manager';
  return renderWorkspace(canCollect ? 'আমার সদস্য' : 'সদস্য তালিকা', 'members', role,
    (error ? '<p role="alert">' + error + '</p>' : '') +
    '<form action="/members" method="get"><label for="member-search">নাম বা সদস্য নম্বর খুঁজুন</label>' +
    '<input id="member-search" name="q" value="' + escapeHtml(term) + '" maxlength="100">' +
    '<button type="submit">খুঁজুন</button></form>' +
    (list ? '<ul class="items">' + list + '</ul>' : '<p>কোনো সদস্য পাওয়া যায়নি।</p>') +
    (page > 1 ? '<p><a href="/members?' + escapeHtml(new URLSearchParams({ q: term, page: String(page - 1) })) + '">আগের পৃষ্ঠা</a></p>' : '') +
    (rows.length > 50 ? '<p><a href="/members?' + escapeHtml(new URLSearchParams({ q: term, page: String(page + 1) })) + '">পরের পৃষ্ঠা</a></p>' : '') +
    createForm);
}

async function createMember(request, response, session, access) {
  if (access.role !== 'admin') return send(response, 403, render('<p>শুধু অ্যাডমিন সদস্য যোগ করতে পারবেন।</p>'));
  if (!isFormPost(request)) return send(response, 403, memberPage([], '', true, 'অনুমোদন যাচাই করা যায়নি।'));
  const fields = await readForm(request);
  if (!fields) return send(response, 413, memberPage([], '', true, 'ফর্মের তথ্য অনেক বড়।'));
  const name = fields.get('name')?.trim().normalize('NFC') ?? '';
  const number = fields.get('number')?.trim().normalize('NFC') ?? '';
  if (!name || name.length > 100 || /[\u0000-\u001f\u007f-\u009f]/u.test(name) ||
      !/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,31}$/u.test(number)) {
    return send(response, 400, memberPage([], '', true, 'সঠিক সদস্য নম্বর ও পূর্ণ নাম দিন।'));
  }
  const result = await query(
    'WITH actor AS MATERIALIZED (SELECT society_id FROM vidyanidhi.staff_accounts WHERE enabled AND NOT password_change_required AND id = ' +
    session.accountId + " AND role = 'admin' AND society_id = " + singleSociety + ' FOR SHARE), ' +
    'created AS (INSERT INTO vidyanidhi.members (society_id, member_number, full_name) ' +
    'SELECT society_id, ' + sqlText(number) + ', ' + sqlText(name) + ' FROM actor ' +
    'ON CONFLICT (society_id, member_number) DO NOTHING RETURNING id) ' +
    "SELECT CASE WHEN EXISTS(SELECT 1 FROM created) THEN 'created' " +
    "WHEN EXISTS(SELECT 1 FROM actor) THEN 'duplicate' ELSE 'forbidden' END;"
  );
  if (result === 'forbidden') return send(response, 403, render('<p>অ্যাডমিনের অনুমতি যাচাই করা যায়নি।</p>'));
  if (result === 'duplicate') return send(response, 409, memberPage([], '', true, 'এই সদস্য নম্বরটি ব্যবহৃত হয়েছে।'));
  return redirect(response, '/members?q=' + encodeURIComponent(number));
}

async function members(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (request.method === 'POST') return await createMember(request, response, session, access);

  const term = (url.searchParams.get('q') ?? '').replace(/\u0000/g, '').trim().slice(0, 100);
  const termSql = sqlText(term);
  const rawPage = url.searchParams.get('page') ?? '1';
  const page = /^[1-9][0-9]{0,5}$/.test(rawPage) ? Number(rawPage) : 1;
  const rows = JSON.parse(await query(
    "SELECT coalesce(json_agg(m ORDER BY m.full_name, m.id), '[]'::json) FROM (" +
    'SELECT m.id::text AS id, m.member_number, m.full_name FROM vidyanidhi.members AS m ' +
    'JOIN vidyanidhi.staff_accounts AS actor ON actor.society_id = m.society_id ' +
    'WHERE actor.id = ' + session.accountId + ' AND actor.enabled AND NOT actor.password_change_required ' +
    'AND actor.society_id = ' + singleSociety +
    " AND (actor.role IN ('admin','manager') OR (actor.role = 'credit_officer' AND EXISTS (" +
    'SELECT 1 FROM vidyanidhi.member_assignments AS a WHERE a.society_id = m.society_id ' +
    'AND a.member_id = m.id AND a.officer_id = actor.id AND a.released_at IS NULL))) ' +
    'AND (strpos(lower(m.full_name), lower(' + termSql + ')) > 0 OR strpos(lower(m.member_number), lower(' + termSql + ')) > 0) ' +
    'ORDER BY m.full_name, m.id LIMIT 51 OFFSET ' + ((page - 1) * 50) + ') AS m;'
  ));
  return send(response, 200, memberPage(rows, term, access.role === 'admin', '', page, access.role === 'credit_officer'));
}


function validRecordId(value) {
  return /^[1-9][0-9]{0,18}$/.test(value ?? '') && BigInt(value) <= 9223372036854775807n;
}

function assignmentPage(member, officers, notice = '') {
  const options = officers.map(officer => '<option value="' + escapeHtml(officer.id) + '"' +
    (officer.id === member.current_officer_id ? ' selected' : '') + '>' + escapeHtml(officer.email) + '</option>').join('');
  return renderWorkspace('ক্রেডিট অফিসার বণ্টন', 'members', 'admin',
    '<p><strong>' + escapeHtml(member.full_name) + '</strong> · ' + escapeHtml(member.member_number) + '</p>' +
    (member.current_officer_email ? '<p>বর্তমান দায়িত্বে: ' + escapeHtml(member.current_officer_email) + '</p>' : '<p>এখনো দায়িত্ব দেওয়া হয়নি।</p>') +
    (notice ? '<p role="status">' + notice + '</p>' : '') +
    (officers.length ? '<form method="post" action="/members/assignment?id=' + escapeHtml(member.id) + '">' +
      '<label for="officer">ক্রেডিট অফিসার</label><select id="officer" name="officer" required>' +
      '<option value="">অফিসার বেছে নিন</option>' + options + '</select><button type="submit">দায়িত্ব সংরক্ষণ করুন</button></form>'
      : '<p>দায়িত্ব দেওয়ার জন্য সক্রিয় ক্রেডিট অফিসার নেই।</p>') +
    '<p><a href="/members">সদস্য তালিকায় ফিরুন</a></p>');
}

async function saveAssignment(session, memberId, officerId) {
  // All interpolated IDs are either validated numeric inputs or database-issued session IDs.
  const statements = [
    'BEGIN;',
    'DO $assignment$',
    'DECLARE',
    '    society bigint;',
    '    current_assignment bigint;',
    '    current_officer bigint;',
    '    transition_time timestamptz;',
    'BEGIN',
    "    PERFORM set_config('vidyanidhi.assignment_result', 'missing', true);",
    '    SELECT society_id INTO society FROM vidyanidhi.staff_accounts WHERE id = ' + session.accountId +
      " AND enabled AND NOT password_change_required AND role = 'admin' AND society_id = " + singleSociety + ' FOR SHARE;',
    "    IF NOT FOUND THEN PERFORM set_config('vidyanidhi.assignment_result', 'forbidden', true); RETURN; END IF;",
    '    PERFORM 1 FROM vidyanidhi.members WHERE id = ' + memberId + ' AND society_id = society FOR UPDATE;',
    '    IF NOT FOUND THEN RETURN; END IF;',
    '    PERFORM 1 FROM vidyanidhi.staff_accounts WHERE id = ' + officerId +
      " AND society_id = society AND enabled AND NOT password_change_required AND role = 'credit_officer' FOR SHARE;",
    "    IF NOT FOUND THEN PERFORM set_config('vidyanidhi.assignment_result', 'invalid_officer', true); RETURN; END IF;",
    '    SELECT id, officer_id INTO current_assignment, current_officer FROM vidyanidhi.member_assignments ' +
      'WHERE society_id = society AND member_id = ' + memberId + ' AND released_at IS NULL FOR UPDATE;',
    '    IF current_officer IS DISTINCT FROM ' + officerId + ' THEN',
    '        transition_time := clock_timestamp();',
    '        UPDATE vidyanidhi.member_assignments SET released_at = transition_time WHERE id = current_assignment;',
    '        INSERT INTO vidyanidhi.member_assignments (society_id, member_id, officer_id, assigned_at) VALUES (society, ' + memberId + ', ' + officerId + ', transition_time);',
    '    END IF;',
    "    PERFORM set_config('vidyanidhi.assignment_result', 'saved', true);",
    'END;',
    '$assignment$;',
    "SELECT current_setting('vidyanidhi.assignment_result');",
    'COMMIT;',
  ];
  return query(statements.join('\n'));
}

async function memberAssignment(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (access.role !== 'admin') return send(response, 403, render('<p>শুধু অ্যাডমিন দায়িত্ব বণ্টন করতে পারবেন।</p>'));

  const memberId = url.searchParams.get('id');
  if (!validRecordId(memberId)) return send(response, 404, render('<p>সদস্য পাওয়া যায়নি।</p>'));
  let notice = url.searchParams.get('saved') === '1' ? 'দায়িত্ব সংরক্ষণ হয়েছে।' : '';
  let status = 200;

  if (request.method === 'POST') {
    if (!isFormPost(request)) return send(response, 403, render('<p>অনুমোদন যাচাই করা যায়নি।</p>'));
    const fields = await readForm(request);
    const officerId = fields?.get('officer');
    if (!validRecordId(officerId)) {
      notice = 'একজন সক্রিয় ক্রেডিট অফিসার বেছে নিন।';
      status = 400;
    } else {
      const result = await saveAssignment(session, memberId, officerId);
      if (result === 'saved') return redirect(response, '/members/assignment?id=' + memberId + '&saved=1');
      if (result === 'forbidden') return send(response, 403, render('<p>অ্যাডমিনের অনুমতি যাচাই করা যায়নি।</p>'));
      if (result === 'missing') return send(response, 404, render('<p>সদস্য পাওয়া যায়নি।</p>'));
      notice = 'বেছে নেওয়া অফিসার এখন দায়িত্ব নেওয়ার জন্য সক্রিয় নেই।';
      status = 400;
    }
  }

  const details = await query(
    'SELECT row_to_json(details) FROM (SELECT m.id::text, m.member_number, m.full_name, ' +
    'a.officer_id::text AS current_officer_id, o.username AS current_officer_email ' +
    'FROM vidyanidhi.members m LEFT JOIN vidyanidhi.member_assignments a ' +
    'ON a.society_id = m.society_id AND a.member_id = m.id AND a.released_at IS NULL ' +
    'LEFT JOIN vidyanidhi.staff_accounts o ON o.id = a.officer_id AND o.society_id = m.society_id ' +
    'WHERE m.id = ' + memberId + ' AND m.society_id = ' + singleSociety + ') details;'
  );
  if (!details) return send(response, 404, render('<p>সদস্য পাওয়া যায়নি।</p>'));
  const officers = JSON.parse(await query(
    "SELECT coalesce(json_agg(o ORDER BY o.email), '[]'::json) FROM (" +
    'SELECT id::text, username AS email FROM vidyanidhi.staff_accounts WHERE enabled AND NOT password_change_required ' +
    "AND role = 'credit_officer' AND society_id = " + singleSociety + ') o;'
  ));
  return send(response, status, assignmentPage(JSON.parse(details), officers, notice));
}


function normalizedAmount(value, allowZero = false) {
  const amount = (value ?? '').trim().replace(/[০-৯]/g, digit => String('০১২৩৪৫৬৭৮৯'.indexOf(digit)));
  if (!/^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,2})?$/.test(amount) || (!allowZero && Number(amount) === 0)) return null;
  return amount;
}

function collectionPage(member, records = [], requestId = randomUUID(), message = '', failed = false) {
  const history = records.length ? '<h3>সাম্প্রতিক আদায়</h3><ul>' + records.map(item =>
    '<li><a href="/print/receipt?id=' + escapeHtml(item.id) + '">রসিদ ' + escapeHtml(item.id) + '</a> · ৳' + escapeHtml(item.amount) + ' · ' + escapeHtml(item.day) + '</li>').join('') +
    '</ul>' : '<p>এখনো কোনো আদায় দেখা যাচ্ছে না।</p>';
  return renderWorkspace('সদস্যের টাকা আদায়', 'members', 'credit_officer',
    '<p><strong>' + escapeHtml(member.full_name) + '</strong> · ' + escapeHtml(member.member_number) + '</p>' +
    (message ? '<p role="' + (failed ? 'alert' : 'status') + '">' + message + '</p>' : '') +
    '<form action="/members/collection?id=' + escapeHtml(member.id) + '" method="post">' +
    '<input type="hidden" name="request_id" value="' + escapeHtml(requestId) + '">' +
    '<label for="amount">আদায়ের পরিমাণ (৳)</label><input id="amount" name="amount" inputmode="decimal" maxlength="15" required>' +
    '<button type="submit">আদায় সংরক্ষণ করুন</button></form>' + history +
    '<p><a href="/members">সদস্য তালিকায় ফিরুন</a></p>');
}

async function memberCollection(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (access.role !== 'credit_officer') return send(response, 403, render('<p>এই পেজটি দায়িত্বপ্রাপ্ত ক্রেডিট অফিসারের জন্য।</p>'));

  const memberId = url.searchParams.get('id');
  if (!validRecordId(memberId)) return send(response, 404, render('<p>সদস্য পাওয়া যায়নি।</p>'));

  // Process a retry before checking current assignments. The database only returns an old receipt to its original officer.
  if (request.method === 'POST' && !isFormPost(request)) {
    return send(response, 403, render('<p>অনুমোদন যাচাই করা যায়নি।</p>'));
  }
  const fields = request.method === 'POST' ? await readForm(request) : null;
  if (request.method === 'POST' && !fields) return send(response, 413, render('<p>ফর্মের তথ্য অনেক বড়।</p>'));
  const requestId = fields?.get('request_id');
  const amount = fields && normalizedAmount(fields.get('amount'));
  const validRequest = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId ?? '');
  let status = 200;
  let message = '';

  if (request.method === 'POST') {
    if (!amount || !validRequest) {
      status = 400;
      message = 'টাকার পরিমাণ সঠিকভাবে লিখুন। দশমিকের পরে সর্বোচ্চ দুই ঘর দিন।';
    } else {
      let receipt;
      try {
        receipt = await query(
          'SELECT vidyanidhi.record_member_collection(actor.society_id, actor.id, ' +
          memberId + ", '" + requestId + "'::uuid, " + amount + ') FROM (' +
          'SELECT society_id, id FROM vidyanidhi.staff_accounts WHERE id = ' + session.accountId +
          " AND enabled AND NOT password_change_required AND role = 'credit_officer' AND society_id = " + singleSociety + ' FOR SHARE) actor;'
        );
      } catch (error) {
        if (error.databaseCode === '42501') return send(response, 403, render('<p>এই সদস্য এখন আপনার দায়িত্বে নেই।</p>'));
        if (error.databaseCode === '23514') return send(response, 409, render('<p>দিনের হিসাব বন্ধ হয়েছে। নতুন আদায় নেওয়া যাচ্ছে না।</p>'));
        if (error.databaseCode !== '22023') throw error;
        status = 409;
        message = 'এই ফর্ম থেকে ভিন্ন তথ্য দিয়ে আগে আদায় হয়েছে। নতুন ফর্মে আবার দিন।';
      }
      if (status === 200) {
        if (!validRecordId(receipt)) return send(response, 403, render('<p>অনুমতি যাচাই করা যায়নি।</p>'));
        return redirect(response, '/members/collection?id=' + memberId + '&receipt=' + receipt);
      }
    }
  }

  const member = await query(
    'SELECT row_to_json(m) FROM (SELECT m.id::text, m.full_name, m.member_number FROM vidyanidhi.members m ' +
    'JOIN vidyanidhi.member_assignments a ON a.society_id = m.society_id AND a.member_id = m.id ' +
    'WHERE m.id = ' + memberId + ' AND m.society_id = ' + singleSociety + ' AND a.released_at IS NULL ' +
    'AND a.officer_id = ' + session.accountId + ') m;'
  );
  if (!member) return send(response, 404, render('<p>আপনার দায়িত্বে এই সদস্য পাওয়া যায়নি।</p>'));
  const records = JSON.parse(await query(
    "SELECT coalesce(json_agg(r ORDER BY r.recorded_at DESC), '[]'::json) FROM (" +
    "SELECT c.id::text, c.amount_bdt::text AS amount, to_char(c.recorded_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') AS day, c.recorded_at " +
    'FROM vidyanidhi.member_collections c JOIN vidyanidhi.member_assignments a ON a.society_id = c.society_id AND a.id = c.assignment_id ' +
    'WHERE a.member_id = ' + memberId + ' AND a.officer_id = ' + session.accountId + ' AND a.society_id = ' + singleSociety +
    ' ORDER BY c.recorded_at DESC LIMIT 12) r;'
  ));
  const receipt = url.searchParams.get('receipt');
  if (status === 200 && validRecordId(receipt)) {
    const saved = records.find(record => record.id === receipt);
    if (saved) message = 'আদায় সংরক্ষণ হয়েছে। রসিদ নম্বর ' + escapeHtml(saved.id) + '।';
  }
  return send(response, status, collectionPage(JSON.parse(member), records,
    status === 400 && validRequest ? requestId : randomUUID(), message, status >= 400));
}


const localReportDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit',
});

function reportDate(input) {
  if (!/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$/.test(input ?? '')) return null;
  const date = new Date(input + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === input ? input : null;
}

function dailyReportPage(date, report, role, error = '') {
  const officers = report.officers.map(row => '<li><bdi>' + escapeHtml(row.email) + '</bdi> · ৳' +
    escapeHtml(row.total) + ' <small>(' + escapeHtml(row.count) + ' রসিদ)</small></li>').join('');
  const receipts = report.receipts.map(row => '<li><a href="/print/receipt?id=' + escapeHtml(row.receipt) + '">রসিদ ' + escapeHtml(row.receipt) + '</a> · ' +
    escapeHtml(row.full_name) + ' (' + escapeHtml(row.member_number) + ') · ৳' +
    escapeHtml(row.amount) + ' <small>· ' + escapeHtml(row.time) + '</small></li>').join('');
  return renderWorkspace('দৈনিক আদায়', 'reports', role, (error ? '<p role="alert">' + error + '</p>' : '') +
    '<form method="get" action="/reports/daily"><label for="report-day">তারিখ</label>' +
    '<input id="report-day" name="day" type="date" value="' + escapeHtml(date) + '" required>' +
    '<button type="submit">রিপোর্ট দেখুন</button></form>' +
    '<p>হিসাবের তারিখ: <time datetime="' + escapeHtml(date) + '">' + escapeHtml(date) + '</time></p>' +
    '<div class="metric">মোট আদায়<strong>৳' + escapeHtml(report.total) + '</strong><p>রসিদ: ' + escapeHtml(report.count) + '</p></div>' +
    (officers ? '<h3>অফিসারভিত্তিক আদায়</h3><ul>' + officers + '</ul>' : '') +
    (receipts ? '<h3>সর্বশেষ রসিদ</h3><ul class="items">' + receipts + '</ul>' : '<p>এই দিনে আদায় নেই।</p>'));
}

async function dailyReport(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');

  const requested = url.searchParams.get('day');
  const date = requested === null ? localReportDate.format(new Date()) : reportDate(requested);
  if (!date) {
    return send(response, 400, dailyReportPage(localReportDate.format(new Date()),
      { total: '0.00', count: '0', officers: [], receipts: [] }, access.role, 'সঠিক তারিখ বেছে নিন।'));
  }
  const daySql = "'" + date + "'::date";
  const report = JSON.parse(await query([
    'WITH scope AS (',
    '  SELECT c.id, c.amount_bdt, c.recorded_at, o.username AS email, m.full_name, m.member_number',
    '  FROM vidyanidhi.member_collections c',
    '  JOIN vidyanidhi.member_assignments a ON a.id = c.assignment_id AND a.society_id = c.society_id',
    '  JOIN vidyanidhi.members m ON m.id = a.member_id AND m.society_id = a.society_id',
    '  JOIN vidyanidhi.staff_accounts o ON o.id = a.officer_id AND o.society_id = a.society_id',
    '  JOIN vidyanidhi.staff_accounts actor ON actor.id = ' + session.accountId + ' AND actor.society_id = c.society_id',
    '  WHERE actor.enabled AND NOT actor.password_change_required AND actor.society_id = ' + singleSociety,
    "  AND (actor.role IN ('admin','manager') OR (actor.role = 'credit_officer' AND a.officer_id = actor.id))",
    '  AND c.recorded_at >= (' + daySql + "::timestamp AT TIME ZONE 'Asia/Dhaka')",
    '  AND c.recorded_at < ((' + daySql + " + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')",
    '), by_officer AS (',
    '  SELECT email, sum(amount_bdt)::text AS total, count(*)::text AS count FROM scope GROUP BY email',
    '), recent AS (',
    "  SELECT id::text AS receipt, amount_bdt::text AS amount, to_char(recorded_at AT TIME ZONE 'Asia/Dhaka', 'HH24:MI') AS time,",
    '    full_name, member_number, recorded_at FROM scope ORDER BY recorded_at DESC, id DESC LIMIT 50',
    ')',
    "SELECT json_build_object('total', coalesce(sum(amount_bdt)::text, '0.00'), 'count', count(*)::text,",
    "  'officers', (SELECT coalesce(json_agg(by_officer ORDER BY email), '[]'::json) FROM by_officer),",
    "  'receipts', (SELECT coalesce(json_agg(recent ORDER BY recorded_at DESC), '[]'::json) FROM recent)) FROM scope;",
  ].join('\n')));
  return send(response, 200, dailyReportPage(date, report, access.role));
}


function memberSavingsPage(data, role, notice = '', failed = false) {
  const member = data.member;
  const accounts = data.accounts;
  const openAccounts = accounts.filter(account => !account.closed);
  const entries = accounts.map(account => '<li><strong>' + escapeHtml(account.label) + '</strong> · ৳' +
    escapeHtml(account.deposited) + ' জমা' + (account.closed ? ' · বন্ধ' : '') +
    '<span class="member-meta"> · দৈনিক লক্ষ্য ৳' + escapeHtml(account.target) + '</span></li>').join('');
  const url = '/members/savings?id=' + escapeHtml(member.id);
  const create = role === 'admin' ? '<details' + (failed ? ' open' : '') + '><summary>সঞ্চয় হিসাব খুলুন</summary>' +
    '<form method="post" action="' + url + '"><input type="hidden" name="action" value="open">' +
    '<label for="savings-label">হিসাবের নাম</label><input id="savings-label" name="label" maxlength="80" required>' +
    '<button type="submit">হিসাব খুলুন</button></form></details>' : '';
  const receiptOptions = data.receipts.map(receipt => '<option value="' + escapeHtml(receipt.id) + '">রসিদ ' +
    escapeHtml(receipt.id) + ' · ৳' + escapeHtml(receipt.amount) + ' · ' + escapeHtml(receipt.day) + '</option>').join('');
  const accountOptions = openAccounts.map(account => '<option value="' + escapeHtml(account.id) + '">' +
    escapeHtml(account.label) + '</option>').join('');
  const post = role !== 'admin' ? '' : receiptOptions && accountOptions
    ? '<h2>রসিদ সঞ্চয়ে পোস্ট করুন</h2><form method="post" action="' + url + '">' +
      '<input type="hidden" name="action" value="post"><label for="receipt">আদায়ের রসিদ</label>' +
      '<select id="receipt" name="receipt" required><option value="">রসিদ বাছুন</option>' + receiptOptions + '</select>' +
      '<label for="savings-account">সঞ্চয় হিসাব</label><select id="savings-account" name="account" required>' +
      '<option value="">হিসাব বাছুন</option>' + accountOptions +
      '</select><button type="submit">সঞ্চয়ে পোস্ট করুন</button></form>'
    : '<p>' + (openAccounts.length ? 'পোস্ট করার মতো নতুন আদায়ের রসিদ নেই।' : 'জমা পোস্টের আগে একটি সঞ্চয় হিসাব খুলুন।') + '</p>';
  return renderWorkspace('সদস্যের সঞ্চয়', 'members', role,
    '<p><strong>' + escapeHtml(member.full_name) + '</strong> · ' + escapeHtml(member.member_number) + '</p>' +
    (notice ? '<p role="' + (failed ? 'alert' : 'status') + '">' + escapeHtml(notice) + '</p>' : '') +
    (entries ? '<ul class="items">' + entries + '</ul>' : '<p>এই সদস্যের সঞ্চয় হিসাব নেই।</p>') +
    '<p><a href="' + url + '&amp;view=statement">সঞ্চয় ও আদায়ের বিবরণী</a></p>' +
    create + post + '<p><a href="/members">সদস্য তালিকায় ফিরুন</a></p>');
}

async function savingsDetails(session, memberId, journalId, statement = false) {
  const activitySql = statement ? [
    "SELECT coalesce(json_agg(r ORDER BY r.recorded_at DESC, r.id DESC), '[]'::json) FROM (",
    "SELECT c.id, c.id::text AS receipt, c.amount_bdt::text AS amount, c.recorded_at,",
    "to_char(c.recorded_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') AS day,",
    "CASE WHEN p.journal_id IS NOT NULL AND j.posted_at IS NOT NULL THEN 'savings'",
    "WHEN j.posted_at IS NOT NULL THEN 'posted' ELSE 'pending' END AS status",
    'FROM member_scope m JOIN vidyanidhi.member_assignments a ON (a.society_id, a.member_id) = (m.society_id, m.id)',
    'JOIN vidyanidhi.member_collections c ON (c.society_id, c.assignment_id) = (a.society_id, a.id)',
    'LEFT JOIN vidyanidhi.journal_entries j ON (j.society_id, j.collection_id) = (c.society_id, c.id)',
    'LEFT JOIN vidyanidhi.savings_receipt_postings p ON (p.society_id, p.journal_id) = (j.society_id, j.id)',
    "WHERE m.role IN ('admin','manager') OR (m.role = 'credit_officer' AND a.officer_id = " + session.accountId + ')',
    'ORDER BY c.recorded_at DESC, c.id DESC LIMIT 51) r',
  ].join(' ') : "SELECT '[]'::json";
  const recentReceiptSql = [
    "SELECT coalesce(json_agg(r ORDER BY r.recorded_at DESC, r.id DESC), '[]'::json) FROM (",
    'SELECT c.id::text, c.amount_bdt::text AS amount, c.recorded_at,',
    "to_char(c.recorded_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') AS day",
    'FROM member_scope m JOIN vidyanidhi.member_assignments a ON (a.society_id, a.member_id) = (m.society_id, m.id)',
    'JOIN vidyanidhi.member_collections c ON (c.society_id, c.assignment_id) = (a.society_id, a.id)',
    "WHERE m.role = 'admin' AND NOT EXISTS (SELECT 1 FROM vidyanidhi.journal_entries j",
    'WHERE (j.society_id, j.collection_id) = (c.society_id, c.id))',
    'ORDER BY c.recorded_at DESC, c.id DESC LIMIT 50) r',
  ].join(' ');
  const result = await query([
    'WITH member_scope AS (',
    'SELECT m.id, m.society_id, m.full_name, m.member_number, actor.role FROM vidyanidhi.members m',
    'JOIN vidyanidhi.staff_accounts actor ON actor.society_id = m.society_id AND actor.id = ' + session.accountId,
    'WHERE actor.enabled AND NOT actor.password_change_required AND m.society_id = ' + singleSociety + ' AND m.id = ' + memberId,
    "AND (actor.role IN ('admin','manager') OR (actor.role = 'credit_officer' AND EXISTS (",
    'SELECT 1 FROM vidyanidhi.member_assignments a WHERE (a.society_id, a.member_id) = (m.society_id, m.id)',
    'AND a.officer_id = actor.id AND a.released_at IS NULL)))',
    '), accounts AS (',
    'SELECT s.id::text, s.label, s.daily_target_bdt::text AS target, s.closed_at IS NOT NULL AS closed,',
    "coalesce(sum(l.amount_bdt)::text, '0.00') AS deposited",
    'FROM member_scope m JOIN vidyanidhi.savings_accounts s ON (s.society_id, s.member_id) = (m.society_id, m.id)',
    'LEFT JOIN vidyanidhi.savings_receipt_postings p ON (p.society_id, p.savings_account_id) = (s.society_id, s.id)',
    'LEFT JOIN vidyanidhi.journal_entries j ON (j.society_id, j.id) = (p.society_id, p.journal_id) AND j.posted_at IS NOT NULL',
    'LEFT JOIN vidyanidhi.journal_lines l ON (l.society_id, l.journal_id) = (j.society_id, j.id)',
    "AND l.side = 'credit' AND l.account_code = 'member_savings_payable' GROUP BY s.id",
    ') SELECT json_build_object(',
    "'member', json_build_object('id', m.id::text, 'full_name', m.full_name, 'member_number', m.member_number),",
    "'accounts', (SELECT coalesce(json_agg(accounts ORDER BY accounts.label, accounts.id), '[]'::json) FROM accounts),",
    "'receipts', (" + recentReceiptSql + "),",
    "'activity', (" + activitySql + "),",
    "'posted', EXISTS(SELECT 1 FROM vidyanidhi.savings_receipt_postings p JOIN vidyanidhi.savings_accounts s",
    'ON (s.society_id, s.id) = (p.society_id, p.savings_account_id)',
    'WHERE (s.society_id, s.member_id) = (m.society_id, m.id) AND p.journal_id = ' + journalId + '))',
    'FROM member_scope m;',
  ].join('\n'));
  return result ? JSON.parse(result) : null;
}

async function openSavingsAccount(session, memberId, label) {
  return query([
    'BEGIN;',
    "SELECT pg_advisory_xact_lock(hashtextextended('open_savings:' || " + memberId + '::text, 0));',
    'WITH actor AS MATERIALIZED (SELECT a.society_id FROM vidyanidhi.staff_accounts a',
    'JOIN vidyanidhi.members m ON m.society_id = a.society_id AND m.id = ' + memberId,
    'WHERE a.id = ' + session.accountId + " AND a.enabled AND a.role = 'admin' AND NOT a.password_change_required",
    'AND a.society_id = ' + singleSociety + ' FOR SHARE OF a),',
    'created AS (INSERT INTO vidyanidhi.savings_accounts (society_id, member_id, label)',
    'SELECT society_id, ' + memberId + ', ' + sqlText(label) + ' FROM actor WHERE NOT EXISTS (',
    'SELECT 1 FROM vidyanidhi.savings_accounts s WHERE s.society_id = actor.society_id AND s.member_id = ' + memberId +
      ' AND s.closed_at IS NULL AND lower(s.label) = lower(' + sqlText(label) + ')) RETURNING id)',
    "SELECT CASE WHEN EXISTS(SELECT 1 FROM created) THEN 'opened' WHEN EXISTS(SELECT 1 FROM actor) THEN 'duplicate' ELSE 'forbidden' END;",
    'COMMIT;',
  ].join('\n'));
}

function memberStatement(response, data) {
  const member = data.member;
  const facts = printFacts([['সদস্য', member.full_name], ['সদস্য নম্বর', member.member_number]]);
  const accounts = data.accounts.map(account => '<tr><th scope="row">' + escapeHtml(account.label) +
    (account.closed ? ' · বন্ধ' : '') + '</th><td class="amount">৳' + escapeHtml(account.deposited) + '</td></tr>').join('');
  const statuses = { savings: 'সঞ্চয়ে পোস্ট হয়েছে', posted: 'খাতায় পোস্ট হয়েছে', pending: 'পোস্টের অপেক্ষায়' };
  const receipts = data.activity.slice(0, 50).map(receipt =>
    '<tr><td>' + escapeHtml(receipt.day) + '</td><th scope="row"><a href="/print/receipt?id=' +
    escapeHtml(receipt.receipt) + '">' + escapeHtml(receipt.receipt) + '</a></th><td class="amount">৳' +
    escapeHtml(receipt.amount) + '</td><td>' + escapeHtml(statuses[receipt.status]) + '</td></tr>').join('');
  const savings = '<h3>সঞ্চয় হিসাবে পোস্ট করা জমা</h3>' + (accounts
    ? '<table><thead><tr><th scope="col">হিসাব</th><th scope="col">মোট জমা</th></tr></thead><tbody>' + accounts + '</tbody></table>'
    : '<p>সঞ্চয় হিসাব নেই।</p>');
  const activity = '<h3>আদায়ের রসিদ</h3>' + (receipts
    ? '<table><thead><tr><th scope="col">তারিখ</th><th scope="col">রসিদ</th><th scope="col">আদায়</th>' +
      '<th scope="col">অবস্থা</th></tr></thead><tbody>' + receipts + '</tbody></table>'
    : '<p>দেখানোর মতো আদায়ের রসিদ নেই।</p>');
  const limit = data.activity.length > 50 ? '<p>সর্বশেষ ৫০টি রসিদ দেখানো হচ্ছে।</p>' : '';
  return printPage(response, 'সদস্যের সঞ্চয় ও আদায়ের বিবরণী', facts + savings + activity + limit,
    '/members/savings?id=' + member.id);
}

async function memberSavings(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  const memberId = url.searchParams.get('id');
  if (!validRecordId(memberId)) return send(response, 404, render('<p>সদস্য পাওয়া যায়নি।</p>'));
  const requestedJournal = url.searchParams.get('posted');
  const statement = request.method === 'GET' && url.searchParams.get('view') === 'statement';
  const details = await savingsDetails(session, memberId, validRecordId(requestedJournal) ? requestedJournal : 'NULL', statement);
  if (!details) return send(response, 404, render('<p>সদস্য পাওয়া যায়নি।</p>'));
  if (statement) return memberStatement(response, details);
  if (request.method === 'GET') {
    return send(response, 200, memberSavingsPage(details, access.role,
      access.role === 'admin' && details.posted ? 'রসিদ সঞ্চয় হিসাবে পোস্ট হয়েছে।' : ''));
  }
  if (access.role !== 'admin' || !isFormPost(request)) {
    return send(response, 403, render('<p>শুধু অ্যাডমিন এই কাজ করতে পারবেন।</p>'));
  }
  const fields = await readForm(request);
  if (!fields) return send(response, 413, render('<p>ফর্মের তথ্য অনেক বড়।</p>'));
  const action = fields.get('action');
  const base = '/members/savings?id=' + memberId;
  const error = (status, message) => send(response, status, memberSavingsPage(details, access.role, message, true));

  if (action === 'open') {
    const label = fields.get('label')?.trim().normalize('NFC') ?? '';
    if (!label || label.length > 80 || /[\u0000-\u001f\u007f-\u009f]/u.test(label)) {
      return error(400, 'সঞ্চয় হিসাবের নাম দিন।');
    }
    const result = await openSavingsAccount(session, memberId, label);
    if (result === 'duplicate') return error(409, 'এই নামে ইতিমধ্যে একটি চালু সঞ্চয় হিসাব আছে।');
    if (result !== 'opened') return error(403, 'অ্যাডমিনের অনুমতি যাচাই করা যায়নি।');
    return redirect(response, base);
  }

  const receipt = fields.get('receipt');
  const account = fields.get('account');
  if (action !== 'post' || !validRecordId(receipt) || !validRecordId(account)) {
    return error(400, 'সঠিক রসিদ ও সঞ্চয় হিসাব বাছুন।');
  }
  try {
    const journal = await query(
      'SELECT vidyanidhi.post_savings_receipt(s.society_id, ' + session.accountId + ', ' + receipt + ', s.id) ' +
      'FROM vidyanidhi.savings_accounts s WHERE s.id = ' + account + ' AND s.member_id = ' + memberId +
      ' AND s.society_id = ' + singleSociety + ';'
    );
    if (!validRecordId(journal)) return error(400, 'এই সদস্যের সঞ্চয় হিসাব বাছুন।');
    return redirect(response, base + '&posted=' + journal);
  } catch (failure) {
    if (failure.databaseCode === '22023') return error(400, 'এই রসিদটি বাছা সঞ্চয় হিসাবে পোস্ট করা যাবে না।');
    if (failure.databaseCode === '23505') return error(409, 'রসিদটি ইতিমধ্যে অন্য হিসাবে পোস্ট হয়েছে।');
    if (failure.databaseCode === '42501') return error(403, 'অ্যাডমিনের অনুমতি যাচাই করা যায়নি।');
    if (failure.databaseCode === '23514') return error(409, 'খাতায় পোস্ট করা যায়নি। লেনদেনের দিন ও খাতের সেটিংস যাচাই করুন।');
    throw failure;
  }
}



function renderCashClosing(date, report, role) {
  if (report.counted !== null && report.counted !== undefined) {
    return '<h2>দৈনিক সমাপনী</h2><p role="status">দিন বন্ধ হয়েছে। গোনা নগদ ৳' + escapeHtml(report.counted) + '।</p>';
  }
  if (report.latest_closed && date <= report.latest_closed) {
    return '<h2>দৈনিক সমাপনী</h2><p>তারিখটি বন্ধ হওয়া হিসাবের সময়সীমায় পড়েছে।</p>';
  }
  if (date > localReportDate.format(new Date())) return '';
  const waiting = Number(report.pending ?? 0);
  return '<h2>দৈনিক সমাপনী</h2>' +
    (waiting ? '<p>পোস্ট বাকি রসিদ: <strong>' + escapeHtml(waiting) + '</strong>। আগে রসিদগুলো খাতায় পোস্ট করুন।</p>'
      : role === 'manager' ? '<p>হাতে গোনা নগদ লিখে মিলিয়ে নিন। দিন বন্ধ হলে ওই তারিখ পর্যন্ত নতুন লেনদেন পোস্ট করা যাবে না।</p>' +
        '<form method="post" action="/reports/cashbook?day=' + escapeHtml(date) + '">' +
        '<label for="counted-cash">হাতে গোনা নগদ (৳)</label><input id="counted-cash" name="counted" inputmode="decimal" maxlength="15" required>' +
        '<button type="submit">দিনের হিসাব বন্ধ করুন</button></form>'
      : '<p>দিনের সমাপনী এখনো হয়নি।</p>');
}

function cashbookPage(date, report, role, notice = '') {
  const money = value => '৳' + escapeHtml(value);
  const summary = '<dl class="ledger-summary">' +
    [['আগের বইয়ের নগদ', report.opening], ['দিনের প্রাপ্তি', report.received], ['দিনের প্রদান', report.paid], ['দিনশেষের বইয়ের নগদ', report.closing]]
      .map(([label, amount]) => '<div><dt>' + label + '</dt><dd>' + money(amount) + '</dd></div>').join('') + '</dl>';
  const accounts = report.accounts.map(row => '<tr><th scope="row">' + escapeHtml(row.label) + '</th>' +
    '<td class="amount">' + money(row.debit_balance) + '</td><td class="amount">' + money(row.credit_balance) + '</td></tr>').join('');
  const recent = report.recent.map(row => '<tr><td><a href="/print/voucher?id=' + escapeHtml(row.id) + '">' + escapeHtml(row.id) + '</a></td><th scope="row">' +
    escapeHtml(row.memo) + '</th><td class="amount">' + money(row.received) +
    '</td><td class="amount">' + money(row.paid) + '</td></tr>').join('');
  return renderWorkspace('ক্যাশবুক ও ট্রায়াল ব্যালেন্স', 'cashbook', role,
    (notice ? '<p role="alert">' + escapeHtml(notice) + '</p>' : '') +
    '<form action="/reports/cashbook" method="get"><label for="cashbook-day">হিসাবের তারিখ</label>' +
    '<input id="cashbook-day" name="day" type="date" value="' + escapeHtml(date) + '" required>' +
    '<button type="submit">হিসাব দেখুন</button></form>' +
    '<p>হিসাবের তারিখ: <time datetime="' + escapeHtml(date) + '">' + escapeHtml(date) + '</time></p>' + summary + renderCashClosing(date, report, role) +
    '<h2>দিনের পোস্ট করা নগদ লেনদেন</h2>' +
    (recent ? '<div class="table-scroll"><table><thead><tr><th scope="col">জার্নাল</th><th scope="col">বিবরণ</th>' +
      '<th scope="col">প্রাপ্তি</th><th scope="col">প্রদান</th></tr></thead><tbody>' + recent + '</tbody></table></div>'
      : '<p>এই দিনে পোস্ট করা নগদ লেনদেন নেই।</p>') +
    (report.more ? '<p>সর্বশেষ ৫০টি নগদ জার্নাল দেখানো হচ্ছে। মোট হিসাবে দিনের সব জার্নাল আছে।</p>' : '') +
    '<h2>তারিখ পর্যন্ত ট্রায়াল ব্যালেন্স</h2>' +
    (accounts ? '<div class="table-scroll"><table><thead><tr><th scope="col">খাত</th><th scope="col">ডেবিট ব্যালেন্স</th>' +
      '<th scope="col">ক্রেডিট ব্যালেন্স</th></tr></thead><tbody>' + accounts + '</tbody><tfoot><tr><th scope="row">মোট</th>' +
      '<td class="amount">' + money(report.debit) + '</td><td class="amount">' + money(report.credit) +
      '</td></tr></tfoot></table></div>' : '<p>এই তারিখ পর্যন্ত খাতায় পোস্ট করা হিসাব নেই।</p>'));
}

const emptyCashbook = { opening: '0.00', received: '0.00', paid: '0.00', closing: '0.00',
  accounts: [], recent: [], more: false, debit: '0.00', credit: '0.00' };

async function cashbookReport(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (!['admin', 'manager'].includes(access.role)) {
    return send(response, 403, render('<p>ক্যাশবুক ও ট্রায়াল ব্যালেন্স অ্যাডমিন এবং ম্যানেজারের জন্য।</p>'));
  }
  const day = url.searchParams.get('day');
  const date = day === null ? localReportDate.format(new Date()) : reportDate(day);
  if (!date) return send(response, 400,
    cashbookPage(localReportDate.format(new Date()), emptyCashbook, access.role, 'সঠিক তারিখ বেছে নিন।'));
  const dateSql = "'" + date + "'::date";
  let notice = '';
  let status = 200;
  if (request.method === 'POST') {
    if (access.role !== 'manager' || !isFormPost(request)) return send(response, 403, render('<p>শুধু ম্যানেজার দিন বন্ধ করতে পারবেন।</p>'));
    const values = await readForm(request);
    if (!values) return send(response, 413, render('<p>ফর্মের তথ্য অনেক বড়।</p>'));
    const counted = normalizedAmount(values.get('counted'), true);
    if (counted === null || date > localReportDate.format(new Date())) {
      notice = 'তারিখ ও হাতে গোনা নগদ সঠিকভাবে দিন।';
      status = 400;
    } else {
      try {
        await query('SELECT vidyanidhi.close_cash_day(' + singleSociety + ', ' + session.accountId + ', ' + dateSql + ', ' + counted + ');');
        return redirect(response, '/reports/cashbook?day=' + date);
      } catch (error) {
        if (error.databaseCode === '42501') return send(response, 403, render('<p>সমাপনী করার অনুমতি যাচাই করা যায়নি।</p>'));
        const explanation = {
          '22023': 'তারিখ ও হাতে গোনা নগদ সঠিকভাবে দিন।',
          '23505': 'এই তারিখের হিসাব আগেই বন্ধ হয়েছে।',
          '23514': 'হাতে গোনা নগদ ও বইয়ের নগদ মিলছে না। অঙ্কটি আবার যাচাই করুন।',
          '55000': 'আদায়ের রসিদ খাতায় পোস্ট বাকি আছে।',
        };
        notice = explanation[error.databaseCode];
        if (!notice) throw error;
        status = error.databaseCode === '22023' ? 400 : 409;
      }
    }
  }
  const result = await query([
    'WITH actor AS (SELECT society_id FROM vidyanidhi.staff_accounts WHERE id = ' + session.accountId,
    "AND enabled AND NOT password_change_required AND role IN ('admin','manager') AND society_id = " + singleSociety + '),',
    'lines AS (SELECT j.id, j.entry_day, j.memo, l.side, l.amount_bdt, l.account_code, a.label',
    'FROM actor JOIN vidyanidhi.journal_entries j ON j.society_id = actor.society_id',
    'JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id) = (j.society_id,j.id)',
    'JOIN vidyanidhi.ledger_accounts a ON (a.society_id,a.code) = (l.society_id,l.account_code)',
    'WHERE j.posted_at IS NOT NULL AND j.entry_day <= ' + dateSql + '),',
    "cash AS (SELECT * FROM lines WHERE account_code = 'cash_on_hand'),",
    'cash_totals AS (SELECT',
    "coalesce(sum(CASE WHEN side = 'debit' THEN amount_bdt ELSE -amount_bdt END) FILTER (WHERE entry_day < " + dateSql + '),0) AS opening,',
    "coalesce(sum(amount_bdt) FILTER (WHERE side = 'debit' AND entry_day = " + dateSql + '),0) AS received,',
    "coalesce(sum(amount_bdt) FILTER (WHERE side = 'credit' AND entry_day = " + dateSql + '),0) AS paid FROM cash),',
    'account_totals AS (SELECT account_code, label,',
    "sum(CASE WHEN side='debit' THEN amount_bdt ELSE -amount_bdt END) AS balance FROM lines GROUP BY account_code,label),",
    'recent AS (SELECT id, memo,',
    "coalesce(sum(amount_bdt) FILTER (WHERE side='debit'),0) AS received,",
    "coalesce(sum(amount_bdt) FILTER (WHERE side='credit'),0) AS paid FROM cash WHERE entry_day = " + dateSql,
    'GROUP BY id,memo ORDER BY id DESC LIMIT 51)',
    "SELECT json_build_object('opening', round(opening,2)::text, 'received', round(received,2)::text,",
    "'paid', round(paid,2)::text, 'closing', round(opening+received-paid,2)::text,",
    "'accounts', (SELECT coalesce(json_agg(json_build_object('label',label,",
    "'debit_balance',round(greatest(balance,0),2)::text,'credit_balance',round(greatest(-balance,0),2)::text)",
    "ORDER BY label, account_code),'[]'::json) FROM account_totals),",
    "'debit', (SELECT round(coalesce(sum(greatest(balance,0)),0),2)::text FROM account_totals),",
    "'credit', (SELECT round(coalesce(sum(greatest(-balance,0)),0),2)::text FROM account_totals),",
    "'recent', (SELECT coalesce(json_agg(json_build_object('id',id::text,'memo',memo,'received',round(received,2)::text,",
    "'paid',round(paid,2)::text) ORDER BY id DESC),'[]'::json) FROM (SELECT * FROM recent ORDER BY id DESC LIMIT 50) r),",
    "'more', (SELECT count(*)>50 FROM recent),",
    "'pending', (SELECT count(*) FROM vidyanidhi.member_collections c WHERE c.society_id=actor.society_id",
    'AND c.recorded_at < ((' + dateSql + " + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')",
    'AND NOT EXISTS (SELECT 1 FROM vidyanidhi.journal_entries j WHERE j.society_id=c.society_id AND j.collection_id=c.id',
    'AND j.posted_at IS NOT NULL AND j.entry_day <= ' + dateSql + ')),',
    "'counted', (SELECT round(counted_bdt,2)::text FROM vidyanidhi.cash_closings WHERE society_id=actor.society_id AND business_day=" + dateSql + '),',
    "'latest_closed', (SELECT max(business_day)::text FROM vidyanidhi.cash_closings WHERE society_id=actor.society_id))",
    'FROM actor CROSS JOIN cash_totals;',
  ].join('\n'));
  if (!result) return send(response, 403, render('<p>ক্যাশবুকের অনুমতি যাচাই করা যায়নি।</p>'));
  return send(response, status, cashbookPage(date, JSON.parse(result), access.role, notice));
}


const loanLabels = { approved: 'অনুমোদিত', rejected: 'নাকচ', pending: 'পর্যালোচনার অপেক্ষায়' };

function loanEntry(row, canReview) {
  return '<li><strong>' + escapeHtml(row.full_name) + '</strong> · ' + escapeHtml(row.member_number) +
    ' · ৳' + escapeHtml(row.amount) + ' · ' + loanLabels[row.decision ?? 'pending'] +
    (canReview ? ' <a href="/loans/review?id=' + escapeHtml(row.id) + '">আবেদন দেখুন</a>' : '') + '</li>';
}

function loanNotice(message) {
  return message ? '<p role="alert">' + escapeHtml(message) + '</p>' : '';
}

function loanPreview(response, item, id) {
  const [whole, fraction = ''] = item.amount.split('.');
  const principal = BigInt(whole + fraction.padEnd(2, '0').slice(0, 2));
  const rate = 12n;
  const count = 112n;
  const profit = (principal * rate + 50n) / 100n;
  const total = principal + profit;
  const bdt = paisa => '৳' + (paisa / 100n) + '.' + String(paisa % 100n).padStart(2, '0');
  const rows = [];
  let priorTotal = 0n;
  let priorPrincipal = 0n;
  for (let number = 1n; number <= count; number++) {
    const cumulativeTotal = (total * number + count / 2n) / count;
    const cumulativePrincipal = cumulativeTotal * principal / total;
    const installment = cumulativeTotal - priorTotal;
    const principalPart = cumulativePrincipal - priorPrincipal;
    rows.push('<tr><th scope="row">' + number + '</th><td class="amount">' + bdt(principalPart) +
      '</td><td class="amount">' + bdt(installment - principalPart) +
      '</td><td class="amount">' + bdt(installment) + '</td></tr>');
    priorTotal = cumulativeTotal;
    priorPrincipal = cumulativePrincipal;
  }
  const facts = printFacts([
    ['সদস্য', item.full_name], ['সদস্য নম্বর', item.member_number], ['আবেদন', id],
    ['মূলধন', bdt(principal)], ['এককালীন মুনাফা (' + rate + '%)', bdt(profit)],
    ['মোট পরিশোধযোগ্য', bdt(total)], ['কিস্তির সংখ্যা', String(count)],
  ]);
  return printPage(response, 'ঋণের কিস্তির প্রাক্‌হিসাব', facts +
    '<p>এটি আবেদনের প্রাক্‌হিসাব। তারিখ নির্ধারণ ও ঋণ বিতরণের হিসাব এখানে করা হয় না। বীমা আলাদা।</p>' +
    '<table><thead><tr><th scope="col">কিস্তি</th><th scope="col">মূলধন</th><th scope="col">মুনাফা</th>' +
    '<th scope="col">মোট</th></tr></thead><tbody>' + rows.join('') + '</tbody><tfoot><tr><th scope="row">মোট</th>' +
    '<td class="amount">' + bdt(principal) + '</td><td class="amount">' + bdt(profit) +
    '</td><td class="amount">' + bdt(total) + '</td></tr></tfoot></table>', '/loans/review?id=' + id);
}

async function loanRoutes(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');

  if (url.pathname === '/loans') {
    const rows = JSON.parse(await query([
      "SELECT coalesce(json_agg(r ORDER BY r.decision IS NOT NULL, r.sort_id DESC),'[]'::json) FROM (",
      'SELECT l.id::text, l.id AS sort_id, l.requested_bdt::text AS amount, l.decision, m.full_name, m.member_number',
      'FROM vidyanidhi.loan_applications l JOIN vidyanidhi.members m ON (m.society_id,m.id)=(l.society_id,l.member_id)',
      'JOIN vidyanidhi.staff_accounts actor ON actor.id=' + session.accountId + ' AND actor.society_id=l.society_id',
      'WHERE actor.enabled AND NOT actor.password_change_required AND actor.society_id=' + singleSociety,
      "AND (actor.role IN ('admin','manager') OR (actor.role='credit_officer' AND EXISTS (",
      'SELECT 1 FROM vidyanidhi.member_assignments a WHERE (a.society_id,a.member_id)=(l.society_id,l.member_id)',
      'AND a.officer_id=actor.id AND a.released_at IS NULL)))',
      'ORDER BY l.decision IS NOT NULL,l.id DESC LIMIT 50) r;',
    ].join('\n')));
    const content = rows.length ? '<ul class="items">' + rows.map(row => loanEntry(row, access.role === 'manager')).join('') + '</ul>'
      : '<p>ঋণের কোনো আবেদন পাওয়া যায়নি।</p>';
    const newLink = access.role === 'manager' ? '' : '<p><a href="/members">নতুন আবেদনের জন্য সদস্য বাছুন</a></p>';
    const limitNote = rows.length === 50 ? '<p>অপেক্ষমাণ আবেদন আগে রেখে সর্বশেষ ৫০টি দেখানো হচ্ছে।</p>' : '';
    return send(response, 200, renderWorkspace('ঋণ আবেদন', 'loans', access.role, newLink + content + limitNote));
  }

  const id = url.searchParams.get('id');
  if (!validRecordId(id)) return send(response, 404, render('<p>রেকর্ড পাওয়া যায়নি।</p>'));
  if (url.pathname === '/loans/new') {
    if (!['admin', 'credit_officer'].includes(access.role)) return send(response, 403, render('<p>ঋণের আবেদন দেওয়ার অনুমতি নেই।</p>'));
    const record = await query(
      'SELECT row_to_json(m) FROM (SELECT m.full_name,m.member_number FROM vidyanidhi.members m ' +
      'JOIN vidyanidhi.staff_accounts actor ON actor.id=' + session.accountId + ' AND actor.society_id=m.society_id ' +
      'WHERE m.id=' + id + ' AND m.society_id=' + singleSociety +
      " AND actor.enabled AND NOT actor.password_change_required AND (actor.role='admin' OR (actor.role='credit_officer' AND EXISTS (" +
      'SELECT 1 FROM vidyanidhi.member_assignments a WHERE (a.society_id,a.member_id)=(m.society_id,m.id) ' +
      'AND a.officer_id=actor.id AND a.released_at IS NULL)))) m;'
    );
    if (!record) return send(response, 404, render('<p>আপনার জন্য এই সদস্য পাওয়া যায়নি।</p>'));
    const member = JSON.parse(record);
    const page = (status, message = '', key = randomUUID(), values = {}) => send(response, status,
      renderWorkspace('নতুন ঋণ আবেদন', 'loans', access.role,
        '<p><strong>' + escapeHtml(member.full_name) + '</strong> · ' + escapeHtml(member.member_number) + '</p>' +
        loanNotice(message) + '<form method="post" action="/loans/new?id=' + id + '">' +
        '<input type="hidden" name="request_id" value="' + escapeHtml(key) + '">' +
        '<label for="loan-amount">আবেদনের পরিমাণ (৳)</label><input id="loan-amount" name="amount" inputmode="decimal" maxlength="15" value="' +
        escapeHtml(values.amount ?? '') + '" required><label for="loan-purpose">ঋণের উদ্দেশ্য</label>' +
        '<textarea id="loan-purpose" name="purpose" rows="3" maxlength="300" required>' + escapeHtml(values.purpose ?? '') +
        '</textarea><button type="submit">আবেদন জমা দিন</button></form>'));
    if (request.method === 'GET') return page(200);
    if (!isFormPost(request)) return page(403, 'অনুমোদন যাচাই করা যায়নি।');
    const form = await readForm(request);
    if (!form) return page(413, 'ফর্মের তথ্য অনেক বড়।');
    const rawAmount = (form.get('amount') ?? '').slice(0, 15);
    const amount = normalizedAmount(form.get('amount'));
    const key = form.get('request_id');
    const purpose = form.get('purpose')?.trim().normalize('NFC') ?? '';
    const validKey = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key ?? '');
    const values = { amount: rawAmount, purpose: purpose.slice(0, 300) };
    if (!amount || !validKey || !purpose || purpose.length > 300 || /\u0000/u.test(purpose)) {
      return page(400, 'সঠিক পরিমাণ ও ঋণের উদ্দেশ্য লিখুন।', validKey ? key : randomUUID(), values);
    }
    try {
      await query('SELECT vidyanidhi.submit_loan_application(' + singleSociety + ', ' + session.accountId +
        ', ' + id + ", '" + key + "'::uuid, " + amount + ', ' + sqlText(purpose) + ');');
      return redirect(response, '/loans');
    } catch (error) {
      if (error.databaseCode === '42501') return page(403, 'এই সদস্যের জন্য আবেদন দেওয়ার অনুমতি নেই।');
      if (error.databaseCode === '23505') return page(409, 'এই ফর্ম থেকে আগে আবেদন জমা হয়েছে। নতুন আবেদন হলে আবার জমা দিন।', randomUUID(), values);
      if (error.databaseCode === '22023') return page(400, 'সদস্য ও আবেদনের তথ্য আবার যাচাই করুন।', key, values);
      throw error;
    }
  }

  if (access.role !== 'manager') return send(response, 403, render('<p>শুধু ম্যানেজার আবেদন পর্যালোচনা করবেন।</p>'));
  const result = await query(
    'SELECT row_to_json(r) FROM (SELECT m.full_name,m.member_number,l.requested_bdt::text AS amount,l.purpose,l.decision,l.decision_note ' +
    'FROM vidyanidhi.loan_applications l JOIN vidyanidhi.members m ON (m.society_id,m.id)=(l.society_id,l.member_id) ' +
    'JOIN vidyanidhi.staff_accounts actor ON actor.society_id=l.society_id AND actor.id=' + session.accountId +
    " WHERE l.id=" + id + ' AND l.society_id=' + singleSociety +
    " AND actor.enabled AND NOT actor.password_change_required AND actor.role='manager') r;"
  );
  if (!result) return send(response, 404, render('<p>ঋণের আবেদন পাওয়া যায়নি।</p>'));
  const item = JSON.parse(result);
  if (request.method === 'GET' && url.searchParams.get('view') === 'preview') return loanPreview(response, item, id);
  const page = (status, message = '') => send(response, status, renderWorkspace('ঋণ আবেদন পর্যালোচনা', 'loans', access.role,
    '<p><strong>' + escapeHtml(item.full_name) + '</strong> · ' + escapeHtml(item.member_number) + ' · ৳' + escapeHtml(item.amount) + '</p>' +
    '<p>উদ্দেশ্য: ' + escapeHtml(item.purpose) + '</p><p>' + loanLabels[item.decision ?? 'pending'] + '</p>' + loanNotice(message) +
    (item.decision ? (item.decision_note ? '<p>মন্তব্য: ' + escapeHtml(item.decision_note) + '</p>' : '') :
      '<form method="post" action="/loans/review?id=' + id + '">' +
      '<label for="decision">সিদ্ধান্ত</label><select id="decision" name="decision" required><option value="">বাছুন</option>' +
      '<option value="approved">অনুমোদন</option><option value="rejected">নাকচ</option></select>' +
      '<label for="decision-note">মন্তব্য (নাকচ করলে কারণ লিখুন)</label>' +
      '<textarea name="note" id="decision-note" rows="3" maxlength="300"></textarea>' +
      '<button type="submit">সিদ্ধান্ত সংরক্ষণ করুন</button></form>') +
    '<p><a href="/loans/review?id=' + id + '&amp;view=preview">কিস্তির প্রাক্‌হিসাব</a></p>' +
    '<p><a href="/loans">আবেদনের তালিকায় ফিরুন</a></p>'));
  if (request.method === 'GET') return page(200);
  if (!isFormPost(request)) return page(403, 'অনুমোদন যাচাই করা যায়নি।');
  const form = await readForm(request);
  if (!form) return page(413, 'ফর্মের তথ্য অনেক বড়।');
  const decision = form.get('decision');
  const note = form.get('note')?.trim().normalize('NFC') ?? '';
  if (!['approved', 'rejected'].includes(decision) || note.length > 300 || /\u0000/u.test(note) || (decision === 'rejected' && !note)) {
    return page(400, 'সিদ্ধান্ত বাছুন এবং নাকচ করলে কারণ লিখুন।');
  }
  try {
    await query('SELECT vidyanidhi.review_loan_application(' + singleSociety + ', ' + session.accountId +
      ', ' + id + ", '" + decision + "', " + sqlText(note) + ');');
    return redirect(response, '/loans/review?id=' + id);
  } catch (error) {
    if (error.databaseCode === '42501') return page(403, 'এই আবেদন পর্যালোচনার অনুমতি নেই।');
    if (error.databaseCode === '23505') return page(409, 'এই আবেদনে ইতিমধ্যে সিদ্ধান্ত হয়েছে।');
    if (error.databaseCode === '22023') return page(400, 'আবেদন ও সিদ্ধান্তের তথ্য আবার যাচাই করুন।');
    throw error;
  }
}


const auditLabels = {
  collection_recorded: 'আদায় নথিভুক্ত', savings_posted: 'সঞ্চয় পোস্ট',
  loan_submitted: 'ঋণ আবেদন জমা', loan_approved: 'ঋণ আবেদন অনুমোদন',
  loan_rejected: 'ঋণ আবেদন নাকচ', cash_closed: 'দিনের নগদ সমাপনী',
};

async function auditLog(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');
  if (!['admin', 'manager'].includes(access.role)) {
    return send(response, 403, render('<p>অডিট লগ দেখার অনুমতি নেই।</p>'));
  }

  const before = url.searchParams.get('before');
  if (before !== null && !validRecordId(before)) {
    return send(response, 400, renderWorkspace('অডিট লগ', 'audit', access.role, '<p role="alert">অডিট লগের পৃষ্ঠা পাওয়া যায়নি।</p><p><a href="/reports/audit">সাম্প্রতিক কার্যক্রম দেখুন</a></p>'));
  }
  const rows = JSON.parse(await query([
    "SELECT coalesce(json_agg(r ORDER BY r.sort_id DESC),'[]'::json) FROM (",
    "SELECT e.id::text,e.id AS sort_id,e.event_type,e.target,o.username,",
    "to_char(e.event_at AT TIME ZONE 'Asia/Dhaka','YYYY-MM-DD HH24:MI') AS event_time",
    'FROM vidyanidhi.audit_events e JOIN vidyanidhi.staff_accounts o ON (o.society_id,o.id)=(e.society_id,e.actor_id)',
    'JOIN vidyanidhi.staff_accounts actor ON actor.society_id=e.society_id AND actor.id=' + session.accountId,
    "WHERE actor.enabled AND NOT actor.password_change_required AND actor.role IN ('admin','manager') AND actor.society_id=" + singleSociety,
    before === null ? '' : 'AND e.id < ' + before,
    'ORDER BY e.id DESC LIMIT 51) r;',
  ].join('\n')));
  const entries = rows.slice(0, 50);
  const list = entries.map(row => '<tr><td>' + escapeHtml(row.event_time) + '</td><th scope="row">' +
    escapeHtml(auditLabels[row.event_type]) + '</th><td><bdi>' + escapeHtml(row.username) + '</bdi></td><td>' +
    escapeHtml(row.target) + '</td></tr>').join('');
  const table = list ? '<div class="table-scroll"><table><thead><tr><th scope="col">ঢাকা সময়</th><th scope="col">কার্যক্রম</th>' +
    '<th scope="col">কর্মকর্তা</th><th scope="col">রেকর্ড</th></tr></thead><tbody>' + list + '</tbody></table></div>'
    : '<p>এই পৃষ্ঠায় কোনো কার্যক্রম নেই।</p>';
  return send(response, 200, renderWorkspace('অডিট লগ', 'audit', access.role, table +
    (before !== null ? '<p><a href="/reports/audit">সাম্প্রতিক কার্যক্রম</a></p>' : '') +
    (rows.length > 50 ? '<p><a href="/reports/audit?before=' + escapeHtml(entries.at(-1).id) + '">আরও পুরোনো কার্যক্রম</a></p>' : '')));
}


const printAction = "document.getElementById('print-page').addEventListener('click', () => window.print());";
const printActionHash = createHash('sha256').update(printAction).digest('base64');

function printPage(response, title, body, back) {
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; script-src 'sha256-" +
      printActionHash + "'",
  }).end('<!doctype html><html lang="bn"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + escapeHtml(title) + ' | বিদ্যানিধি</title>' + favicon + '<style>' +
    'body{font:100%/1.55 "Noto Sans Bengali","Nirmala UI",system-ui,sans-serif;background:#f3f5fa;color:#1b263e;margin:0;padding:clamp(.8rem,4vw,3rem)}' +
    'main{max-width:46rem;margin:auto;background:#fff;padding:clamp(1rem,5vw,2.5rem);border:1px solid #d8deeb;border-radius:.7rem;overflow-wrap:anywhere}' +
    'header{display:flex;align-items:center;gap:1rem;border-bottom:2px solid #283b63;padding-bottom:.8rem;margin-bottom:1rem}header img{display:block;width:clamp(3.5rem,13vw,5rem);height:auto;flex:none;object-fit:contain;padding:3px}header p{margin:0;color:#535c70}h1{font-size:1.45rem;margin:.2rem 0}h2{margin:.8rem 0}' +
    'nav{display:flex;align-items:center;justify-content:space-between;gap:.6rem;max-width:46rem;margin:0 auto .75rem}' +
    'button{font:inherit;padding:.45rem .85rem;border:0;border-radius:.4rem;color:white;background:#283b63;cursor:pointer}a{color:#392d79}' +
    ':focus-visible{outline:3px solid #6848cf;outline-offset:3px}' +
    'dl{display:grid;grid-template-columns:minmax(7rem,10rem) 1fr;gap:.4rem;margin-bottom:1.2rem}dt{color:#505a6d}dd{margin:0;font-weight:650}' +
    'table{width:100%;border-collapse:collapse}th,td{padding:.45rem;border-bottom:1px solid #ccd3df;text-align:start}td.amount{white-space:nowrap;text-align:end}' +
    'tfoot th,tfoot td{font-weight:700;border-top:2px solid #333}.sum{font-size:1.45rem;font-weight:750;margin-top:.5rem}' +
    '@media print{nav,.screen-motto{display:none}body{padding:0;background:white;color:black}main{max-width:none;padding:0;border:0}tr{break-inside:avoid}@page{margin:14mm}}' +
    '</style><nav><a href="' + escapeHtml(back) + '">ফিরে যান</a><button id="print-page" type="button">প্রিন্ট / PDF</button></nav>' +
    '<main><header><img src="' + logoPath + '" alt="" width="80" height="80"><div><p class="screen-motto">' + motto +
    '</p><h1>' + escapeHtml(societyName) + '</h1></div></header><h2>' +
    escapeHtml(title) + '</h2>' + body + '</main><script>' + printAction + '</script></html>');
}

function printFacts(pairs) {
  return '<dl>' + pairs.map(([label, value]) => '<dt>' + escapeHtml(label) + '</dt><dd>' + escapeHtml(value) + '</dd>').join('') + '</dl>';
}

async function printRecord(request, response, url) {
  const session = activeSession(request);
  if (!session) return redirect(response, '/login');
  const access = await officerAccess(session);
  if (!access) return redirect(response, '/login');
  if (session.temporary || access.temporary) return redirect(response, '/password/change');

  const id = url.searchParams.get('id');
  if (!validRecordId(id)) return send(response, 404, render('<p>রেকর্ড পাওয়া যায়নি।</p>'));

  if (url.pathname === '/print/receipt') {
    const row = await query([
      'SELECT row_to_json(r) FROM (SELECT c.id::text,c.amount_bdt::text AS amount,m.full_name,m.member_number,',
      "to_char(c.recorded_at AT TIME ZONE 'Asia/Dhaka','YYYY-MM-DD HH24:MI') AS received,",
      'o.username AS collector,j.id::text AS journal_id FROM vidyanidhi.member_collections c',
      'JOIN vidyanidhi.member_assignments a ON (a.society_id,a.id)=(c.society_id,c.assignment_id)',
      'JOIN vidyanidhi.members m ON (m.society_id,m.id)=(a.society_id,a.member_id)',
      'JOIN vidyanidhi.staff_accounts o ON (o.society_id,o.id)=(a.society_id,a.officer_id)',
      'JOIN vidyanidhi.staff_accounts actor ON actor.society_id=c.society_id AND actor.id=' + session.accountId,
      'LEFT JOIN vidyanidhi.journal_entries j ON j.society_id=c.society_id AND j.collection_id=c.id AND j.posted_at IS NOT NULL',
      'WHERE c.id=' + id + ' AND actor.society_id=' + singleSociety + ' AND actor.enabled AND NOT actor.password_change_required',
      "AND (actor.role IN ('admin','manager') OR (actor.role='credit_officer' AND a.officer_id=actor.id))) r;",
    ].join('\n'));
    if (!row) return send(response, 404, render('<p>আদায়ের রসিদ পাওয়া যায়নি।</p>'));
    const data = JSON.parse(row);
    return printPage(response, 'আদায়ের রসিদ', printFacts([
      ['রসিদ নম্বর', data.id], ['সদস্য', data.full_name], ['সদস্য নম্বর', data.member_number],
      ['আদায়ের সময়', data.received], ['আদায়কারী', data.collector],
      ['খাতায় অবস্থা', data.journal_id ? 'পোস্ট হয়েছে · জার্নাল ' + data.journal_id : 'পোস্ট অপেক্ষমাণ'],
    ]) + '<p class="sum">আদায় ৳' + escapeHtml(data.amount) + '</p>', '/reports/daily');
  }

  if (!['admin', 'manager'].includes(access.role)) return send(response, 403, render('<p>ভাউচার দেখার অনুমতি নেই।</p>'));
  const row = await query([
    'WITH entry AS (SELECT j.society_id,j.id,j.entry_day,j.memo,j.collection_id,o.username',
    'FROM vidyanidhi.journal_entries j JOIN vidyanidhi.staff_accounts o ON (o.society_id,o.id)=(j.society_id,j.created_by)',
    'JOIN vidyanidhi.staff_accounts actor ON actor.society_id=j.society_id AND actor.id=' + session.accountId,
    'WHERE j.id=' + id + ' AND j.posted_at IS NOT NULL AND actor.society_id=' + singleSociety,
    "AND actor.enabled AND NOT actor.password_change_required AND actor.role IN ('admin','manager')),",
    'lines AS (SELECT l.line_number,a.label,l.side,round(l.amount_bdt,2)::text AS amount FROM entry e',
    'JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(e.society_id,e.id)',
    'JOIN vidyanidhi.ledger_accounts a ON (a.society_id,a.code)=(l.society_id,l.account_code))',
    "SELECT json_build_object('id',e.id::text,'day',e.entry_day::text,'memo',e.memo,'operator',e.username,",
    "'receipt',e.collection_id::text,'lines',(SELECT json_agg(lines ORDER BY line_number) FROM lines),",
    "'total',(SELECT round(sum(amount::numeric),2)::text FROM lines WHERE side='debit')) FROM entry e;",
  ].join('\n'));
  if (!row) return send(response, 404, render('<p>পোস্ট করা ভাউচার পাওয়া যায়নি।</p>'));
  const data = JSON.parse(row);
  const details = [['ভাউচার নম্বর', data.id], ['হিসাবের তারিখ', data.day], ['বিবরণ', data.memo], ['নথিভুক্ত করেছেন', data.operator]];
  if (data.receipt) details.push(['আদায়ের রসিদ', data.receipt]);
  const lines = data.lines.map(line => '<tr><th scope="row">' + escapeHtml(line.label) + '</th><td class="amount">' +
    (line.side === 'debit' ? '৳' + escapeHtml(line.amount) : '—') + '</td><td class="amount">' +
    (line.side === 'credit' ? '৳' + escapeHtml(line.amount) : '—') + '</td></tr>').join('');
  return printPage(response, 'হিসাবের ভাউচার', printFacts(details) +
    '<table><thead><tr><th scope="col">হিসাবের খাত</th><th scope="col">ডেবিট</th><th scope="col">ক্রেডিট</th></tr></thead><tbody>' +
    lines + '</tbody><tfoot><tr><th scope="row">মোট</th><td class="amount">৳' + escapeHtml(data.total) +
    '</td><td class="amount">৳' + escapeHtml(data.total) + '</td></tr></tfoot></table>', '/reports/cashbook?day=' + data.day);
}

const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (request, response) => {
  try {
    if (request.url === logoPath && ['GET', 'HEAD'].includes(request.method)) {
      return response.writeHead(200, {
        'Content-Type': 'image/webp',
        'Content-Length': logoBytes.length,
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      }).end(request.method === 'HEAD' ? undefined : logoBytes);
    }
    if (request.url === '/healthz') {
      if (request.method !== 'GET') return response.writeHead(405, { Allow: 'GET' }).end();
      try {
        await query('SELECT 1;');
        return send(response, 200, '{"status":"ok","database":"ok"}', 'application/json; charset=utf-8');
      } catch {
        return send(response, 503, '{"status":"unavailable","database":"unavailable"}', 'application/json; charset=utf-8');
      }
    }
    if (request.method === 'GET' && request.url === '/') return redirect(response, '/login');
    if (request.method === 'GET' && request.url === '/login') return send(response, 200, loginPage());
    if (request.method === 'POST' && request.url === '/login') return await login(request, response);
    if (request.url === '/password/change' && ['GET', 'POST'].includes(request.method)) {
      return await changeTemporaryPassword(request, response);
    }
    if (request.method === 'POST' && request.url === '/logout' && sameOrigin(request)) {
      sessions.delete(sessionToken(request));
      response.setHeader('Set-Cookie', cookieName + '=' + cookieFlags + '; Max-Age=0');
      return redirect(response, '/login');
    }
    if (request.url === '/admin/officers' && ['GET', 'POST'].includes(request.method)) {
      return await adminOfficers(request, response);
    }
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/loans' && request.method === 'GET' ||
        ['/loans/new', '/loans/review'].includes(url.pathname) && ['GET','POST'].includes(request.method)) {
      return await loanRoutes(request, response, url);
    }
    if (['/print/receipt','/print/voucher'].includes(url.pathname) && request.method === 'GET') {
      return await printRecord(request, response, url);
    }
    if (url.pathname === '/reports/audit' && request.method === 'GET') {
      return await auditLog(request, response, url);
    }
    if (url.pathname === '/reports/cashbook' && ['GET', 'POST'].includes(request.method)) {
      return await cashbookReport(request, response, url);
    }
    if (url.pathname === '/reports/daily' && request.method === 'GET') {
      return await dailyReport(request, response, url);
    }
    if (url.pathname === '/members/savings' && ['GET', 'POST'].includes(request.method)) {
      return await memberSavings(request, response, url);
    }
    if (url.pathname === '/members/collection' && ['GET', 'POST'].includes(request.method)) {
      return await memberCollection(request, response, url);
    }
    if (url.pathname === '/members/assignment' && ['GET', 'POST'].includes(request.method)) {
      return await memberAssignment(request, response, url);
    }
    if (url.pathname === '/members' && ['GET', 'POST'].includes(request.method)) {
      return await members(request, response, url);
    }
    if (request.method === 'GET' && request.url === '/office') {
      const session = activeSession(request);
      if (!session) return redirect(response, '/login');
      const access = await officerAccess(session);
      if (!access) return redirect(response, '/login');
      if (session.temporary || access.temporary) return redirect(response, '/password/change');
      const date = localReportDate.format(new Date());
      return send(response, 200, officeDashboard(access.role, date, await officeSummary(session, date)));
    }
    return send(response, 404, render('<p>পাতাটি পাওয়া যায়নি।</p>'));
  } catch {
    if (!response.headersSent && !response.destroyed) send(response, 503, loginPage(databaseUnavailable));
  }
});

server.listen(3100, '127.0.0.1');
