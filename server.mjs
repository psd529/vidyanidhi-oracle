import { execFile } from 'node:child_process';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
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
      '-U', 'vidyanidhi', '-d', 'vidyanidhi', '-v', 'ON_ERROR_STOP=1',
    ], { timeout: 2000 }, (error, stdout) => {
      if (error) reject(error);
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
  return '<!doctype html><html lang="bn"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>বিদ্যানিধি</title><style>' +
    ':root{font-family:"Noto Sans Bengali",system-ui,sans-serif;color:#18352d;background:#edf4ef}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:1rem}main{width:min(100%,27rem);background:#fff;border:1px solid #d3e2d8;padding:2rem;border-radius:1rem}h1{margin:0 0 .3rem;font-size:2rem}h2{font-size:1.15rem;margin:0 0 1.4rem;font-weight:500}label{display:block;margin:.9rem 0 .3rem;font-weight:600}input,button{width:100%;font:inherit;min-height:2.8rem;padding:.6rem .8rem;border:1px solid #799487;border-radius:.4rem}button{margin-top:1.25rem;color:white;background:#174d3a;cursor:pointer}input:focus-visible,button:focus-visible{outline:3px solid #217854;outline-offset:3px}p[role=alert]{color:#a12525}</style><main><h1>বিদ্যানিধি</h1>' + content + '</main></html>';
}

const societyName = 'বিদ্যানিধি ঋণদান ও সমবায় সমিতি লিমিটেড';

function renderAuth(content) {
  return `<!doctype html>
<html lang="bn">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${societyName}</title>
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
      display: grid;
      place-items: center;
      width: 4rem;
      aspect-ratio: 1;
      margin-bottom: 1.8rem;
      border-radius: 1.05rem;
      color: #150e25;
      background: linear-gradient(140deg, #ffad5c 2%, #f080b6 52%, #af9aff 100%);
      box-shadow: 0 .7rem 1.8rem #c165c04a;
      font-size: 1.9rem;
      font-weight: 800;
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
    @media (max-width: 650px) {
      main { grid-template-columns: minmax(0, 1fr); max-width: 31rem; }
      header { padding: 1.5rem 1.75rem; }
      .mark { width: 2.85rem; margin-bottom: .8rem; font-size: 1.4rem; }
      h1 { max-width: none; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <span class="mark" aria-hidden="true">বি</span>
      <p class="invocation">শ্রীশ্রী গুরু-গৌরাঙ্গ জয়তঃ</p>
      <h1>${societyName}</h1>
    </header>
    <section aria-labelledby="auth-heading">${content}</section>
  </main>
</body>
</html>`;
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
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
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
  return renderAuth('<h2 id="auth-heading">অফিসার অ্যাকাউন্ট</h2>' +
    (error ? '<p role="alert">' + error + '</p>' : '') + confirmation +
    (created ? '<p><a href="/admin/officers">আরেকটি অ্যাকাউন্ট তৈরি করুন</a></p>' : form + roster) +
    '<p><a href="/office">অফিস ডেস্কে ফিরুন</a></p>');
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

const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (request, response) => {
  try {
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
    if (request.method === 'GET' && request.url === '/office') {
      const session = activeSession(request);
      if (!session) return redirect(response, '/login');
      const access = await officerAccess(session);
      if (!access) return redirect(response, '/login');
      if (session.temporary || access.temporary) return redirect(response, '/password/change');
      const adminLink = access.role === 'admin' ? '<p><a href="/admin/officers">অফিসার অ্যাকাউন্ট পরিচালনা</a></p>' : '';
      return send(response, 200, render('<h2>অফিস ডেস্ক</h2>' + adminLink + '<form method="post" action="/logout"><button type="submit">লগ আউট</button></form>'));
    }
    return send(response, 404, render('<p>পাতাটি পাওয়া যায়নি।</p>'));
  } catch {
    if (!response.headersSent && !response.destroyed) send(response, 503, loginPage(databaseUnavailable));
  }
});

server.listen(3100, '127.0.0.1');
