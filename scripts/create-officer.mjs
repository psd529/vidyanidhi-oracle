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
  const societyId = query('SELECT min(id) FROM vidyanidhi.societies HAVING count(*) = 1;');
  if (!societyId) {
    throw new Error('Exactly one society must be configured.');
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

  // Values interpolated here contain only the validated numeric ID, email, role, and hash alphabets.
  const insertedId = query(
    'INSERT INTO vidyanidhi.staff_accounts (society_id, username, password_hash, role, enabled) VALUES (' +
    societyId + ", '" + email + "', '" + hash + "', '" + role + "', true) " +
    'ON CONFLICT (society_id, username) DO NOTHING RETURNING id;'
  );
  if (!insertedId) {
    throw new Error('An officer account already uses that email in this society.');
  }
  console.log('Created officer account ' + insertedId + '.');
}

try {
  createOfficer();
} catch (error) {
  console.error(error.status === undefined ? error.message : 'The database operation failed.');
  process.exitCode = 1;
}
