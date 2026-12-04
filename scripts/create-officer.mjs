import { execFileSync } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';

function query(sql) {
  return execFileSync('/usr/bin/psql', [
    '-X', '-w', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1',
    '-h', '/var/run/postgresql', '-U', 'vidyanidhi', '-d', 'vidyanidhi',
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
  const [societyId, rawUsername, role, ...extra] = process.argv.slice(2);
  const username = rawUsername?.trim().toLowerCase();
  if (!/^[1-9][0-9]{0,18}$/.test(societyId ?? '') || BigInt(societyId) > 9223372036854775807n ||
      !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(username ?? '') || !['admin', 'manager', 'credit_officer'].includes(role) || extra.length) {
    throw new Error('Usage: node create-officer.mjs SOCIETY_ID USERNAME ROLE');
  }
  if (!query('SELECT 1 FROM vidyanidhi.societies WHERE id = ' + societyId + ';')) {
    throw new Error('That society ID does not exist.');
  }

  const password = readPassword('Officer password: ');
  if ([...password].length < 14 || Buffer.byteLength(password) > 256) {
    throw new Error('Use at least 14 characters and at most 256 UTF-8 bytes.');
  }
  if (password !== readPassword('Confirm password: ')) {
    throw new Error('The passwords do not match.');
  }

  const salt = randomBytes(16);
  const digest = scryptSync(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
  const hash = ['scrypt', 32768, 8, 3, salt.toString('hex'), digest.toString('hex')].join('$');

  // Values interpolated here contain only the validated numeric, username, and hash alphabets.
  const insertedId = query(
    'INSERT INTO vidyanidhi.staff_accounts (society_id, username, password_hash, role, enabled) VALUES (' +
    societyId + ", '" + username + "', '" + hash + "', '" + role + "', true) " +
    'ON CONFLICT (society_id, username) DO NOTHING RETURNING id;'
  );
  if (!insertedId) {
    throw new Error('An officer account already uses that username in this society.');
  }
  console.log('Created officer account ' + insertedId + '.');
}

try {
  createOfficer();
} catch (error) {
  console.error(error.status === undefined ? error.message : 'The database operation failed.');
  process.exitCode = 1;
}
