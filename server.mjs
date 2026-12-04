import { execFile } from 'node:child_process';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { promisify } from 'node:util';

const run = promisify(execFile);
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

async function query(sql) {
  const { stdout } = await run('/usr/bin/psql', [
    '-X', '-w', '-A', '-t', '-h', '/var/run/postgresql',
    '-U', 'vidyanidhi', '-d', 'vidyanidhi', '-v', 'ON_ERROR_STOP=1', '-c', sql,
  ], { timeout: 2000 });
  return stdout.trim();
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

function loginPage(error = '') {
  return render('<h2>অফিসার লগইন</h2>' + (error ? '<p role="alert">' + error + '</p>' : '') +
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
  return render('<h2>নতুন পাসওয়ার্ড সেট করুন</h2>' +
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

    const salt = randomBytes(16);
    const digest = await deriveKey(next, salt, 64, scryptOptions);
    const nextHash = ['scrypt', 32768, 8, 3, salt.toString('hex'), digest.toString('hex')].join(' {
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
    if (!email || email.length > 254 || !/^[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/.test(email) ||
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
    if (request.method === 'GET' && request.url === '/office') {
      const token = sessionToken(request);
      const session = sessions.get(token);
      if (!session || session.expiresAt <= Date.now()) return redirect(response, '/login');
      if (session.temporary) return redirect(response, '/password/change');
      const accountState = await query('SELECT password_change_required FROM vidyanidhi.staff_accounts WHERE enabled AND id = ' + session.accountId + ' AND society_id = ' + singleSociety + ';');
      if (accountState !== 'f') {
        sessions.delete(token);
        return redirect(response, '/login');
      }
      return send(response, 200, render('<h2>অফিস ডেস্ক</h2><form method="post" action="/logout"><button type="submit">লগ আউট</button></form>'));
    }
    return send(response, 404, render('<p>পাতাটি পাওয়া যায়নি।</p>'));
  } catch {
    if (!response.headersSent && !response.destroyed) send(response, 503, loginPage(databaseUnavailable));
  }
});

server.listen(3100, '127.0.0.1');
);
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
  if (!sameOrigin(request) || request.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') {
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
    let body = '';
    let tooLarge = false;
    for await (const chunk of request.setEncoding('utf8')) {
      if (!tooLarge && body.length + chunk.length <= 2048) body += chunk;
      else tooLarge = true;
    }
    if (tooLarge) return send(response, 413, loginPage(loginError));
    const fields = new URLSearchParams(body);
    const email = fields.get('email')?.trim().toLowerCase();
    const password = fields.get('password');
    if (!email || email.length > 254 || !/^[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/.test(email) ||
        !password || Buffer.byteLength(password) > 256) return send(response, 400, loginPage(loginError));

    // The email has been restricted to SQL-literal-safe alphabets above.
    const [accountId, hash] = (await query(
      "SELECT id, password_hash FROM vidyanidhi.staff_accounts WHERE enabled AND society_id = " + singleSociety + " AND username = '" + email + "';"
    )).split('|');
    if (!(await verifyPassword(password, hash))) return send(response, 401, loginPage(loginError));

    if (sessions.size >= 1000) return send(response, 503, loginPage(databaseUnavailable));
    const token = randomBytes(32).toString('hex');
    sessions.set(token, { accountId, expiresAt: Date.now() + sessionAgeSeconds * 1000 });
    response.setHeader('Set-Cookie', cookieName + '=' + token + cookieFlags + '; Max-Age=' + sessionAgeSeconds);
    return redirect(response, '/office');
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
    if (request.method === 'POST' && request.url === '/logout' && sameOrigin(request)) {
      sessions.delete(sessionToken(request));
      response.setHeader('Set-Cookie', cookieName + '=' + cookieFlags + '; Max-Age=0');
      return redirect(response, '/login');
    }
    if (request.method === 'GET' && request.url === '/office') {
      const token = sessionToken(request);
      const session = sessions.get(token);
      if (!session || session.expiresAt <= Date.now() ||
          !(await query('SELECT 1 FROM vidyanidhi.staff_accounts WHERE enabled AND id = ' + session.accountId + ' AND society_id = ' + singleSociety + ';'))) {
        sessions.delete(token);
        return redirect(response, '/login');
      }
      return send(response, 200, render('<h2>অফিস ডেস্ক</h2><form method="post" action="/logout"><button type="submit">লগ আউট</button></form>'));
    }
    return send(response, 404, render('<p>পাতাটি পাওয়া যায়নি।</p>'));
  } catch {
    if (!response.headersSent && !response.destroyed) send(response, 503, loginPage(databaseUnavailable));
  }
});

server.listen(3100, '127.0.0.1');
