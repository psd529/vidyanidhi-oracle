import { execFileSync } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { maximumPasswordBytes, minimumPasswordLength, validNewPassword } from '../src/auth/password-policy.mjs';

function query(sql) {
  const database = process.env.VIDYANIDHI_DB_NAME;
  if (!database) throw new Error('স্পষ্টভাবে VIDYANIDHI_DB_NAME সেট করুন।');
  return execFileSync('/usr/bin/psql', [
    '-X', '-w', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1',
    '-h', process.env.VIDYANIDHI_DB_HOST || '/var/run/postgresql',
    '-U', process.env.VIDYANIDHI_DB_USER || 'vidyanidhi', '-d', database,
  ], { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function readPassword(prompt) {
  // A controlling terminal is required. The password goes only through a private pipe.
  try {
    return execFileSync('/bin/bash', [
      '-c', 'printf "%s" "$1" >/dev/tty; IFS= read -rs password </dev/tty || exit 1; printf "\n" >/dev/tty; printf "%s" "$password"',
      'read-password', prompt,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    throw new Error('Enter the password in an interactive terminal.');
  }
}

function createOfficer() {
  const [rawEmail, role, ...extra] = process.argv.slice(2);
  const email = rawEmail?.trim().toLowerCase();
  if (!email || email.length > 254 || !/^[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/.test(email) || !['admin', 'manager', 'credit_officer'].includes(role) || extra.length) {
    throw new Error('Usage: node create-officer.mjs EMAIL ROLE');
  }
  const password = readPassword('Officer password: ');
  if (!validNewPassword(password)) {
    throw new Error('Use at least ' + minimumPasswordLength + ' characters and at most ' + maximumPasswordBytes + ' UTF-8 bytes.');
  }
  if (password !== readPassword('Confirm password: ')) {
    throw new Error('The passwords do not match.');
  }

  const salt = randomBytes(16);
  const digest = scryptSync(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
  const hash = ['scrypt', 32768, 8, 3, salt.toString('hex'), digest.toString('hex')].join('$');

  // One statement, so the exactly-one-society check and the insert cannot
  // race each other, and the audit row lands with the account or not at all.
  // The CLI has no signed-in actor, so the new account is its own actor and
  // the target is marked ':cli' to tell it apart from panel creations. The
  // audit insert is skipped on databases migrated before officer_created
  // existed (migration 059), where the event type is not allowed yet.
  // Values interpolated here contain only the validated email, role, and
  // hash alphabets.
  const outcome = query(
    'WITH society AS (SELECT min(id) AS id FROM vidyanidhi.societies HAVING count(*) = 1), ' +
    'created AS (INSERT INTO vidyanidhi.staff_accounts (society_id, username, password_hash, role, enabled) ' +
    "SELECT id, '" + email + "', '" + hash + "', '" + role + "', true FROM society WHERE id IS NOT NULL " +
    'ON CONFLICT (society_id, username) DO NOTHING RETURNING id, society_id), ' +
    'audit AS (INSERT INTO vidyanidhi.audit_events (society_id, actor_id, event_type, target) ' +
    "SELECT society_id, id, 'officer_created', id::text || ':cli' FROM created " +
    "WHERE EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_events_event_type_check' " +
    "AND pg_get_constraintdef(oid) LIKE '%officer_created%') RETURNING id) " +
    "SELECT CASE WHEN EXISTS (SELECT 1 FROM created) THEN (SELECT id::text FROM created) " +
    "WHEN (SELECT id FROM society) IS NULL THEN 'no-society' ELSE 'duplicate' END;"
  );
  if (outcome === 'no-society') {
    throw new Error('Exactly one society must be configured.');
  }
  if (outcome === 'duplicate') {
    throw new Error('An officer account already uses that email in this society.');
  }
  console.log('Created officer account ' + outcome + '.');
}

try {
  createOfficer();
} catch (error) {
  console.error(error.status === undefined ? error.message : 'The database operation failed.');
  process.exitCode = 1;
}
