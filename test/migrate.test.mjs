import { readdirSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkAppliedMigrations, migrationChecksum, validateMigrationFiles } from '../scripts/migrate.mjs';

const file = (version, body = '') => ({
  name: String(version).padStart(3, '0') + '_step.sql',
  content: 'DO $$ BEGIN IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=' +
    version + ') THEN RETURN; END IF; ' + body +
    ' INSERT INTO vidyanidhi.schema_migrations(version) VALUES (' + version + '); END $$;',
});

test('migration runner rejects drift instead of silently succeeding', () => {
  const good = validateMigrationFiles([file(2), file(1)]);
  assert.deepEqual(good.map(migration => migration.version), [1, 2]);
  assert.equal(good[0].checksum, migrationChecksum(good[0].content));

  // Filename version disagrees with the version recorded inside the file.
  assert.throws(() => validateMigrationFiles([
    file(1),
    { name: '002_step.sql', content: file(3).content },
  ]), /does not match/);
  // Duplicate version.
  assert.throws(() => validateMigrationFiles([
    file(1), { name: '001_other.sql', content: file(1).content },
  ]), /duplicate migration version 1/);
  // Gap in the sequence.
  assert.throws(() => validateMigrationFiles([file(1), file(3)]), /gap: expected version 2/);
  // A stray .sql file that is not a numbered migration is not ignored.
  assert.throws(() => validateMigrationFiles([file(1), { name: 'fix.sql', content: '' }]),
    /filename must look like/);
  // Non-SQL files in the directory are fine.
  assert.equal(validateMigrationFiles([file(1), { name: 'README.md', content: '' }]).length, 1);
});

test('migration runner refuses a newer database and edited applied files', () => {
  const migrations = validateMigrationFiles([file(1), file(2)]);
  // Database ahead of the code (e.g. rolled-back deploy): refuse.
  assert.match(checkAppliedMigrations(migrations, [{ version: 3, checksum: null }]).join('\n'),
    /database is newer than this code/);
  // Applied file edited afterwards: checksum mismatch.
  assert.match(checkAppliedMigrations(migrations,
    [{ version: 1, checksum: migrationChecksum('tampered') }]).join('\n'),
    /checksum mismatch/);
  // Matching checksum, and legacy rows without a checksum yet, both pass —
  // the runner backfills legacy checksums trust-on-first-use.
  assert.deepEqual(checkAppliedMigrations(migrations, [
    { version: 1, checksum: migrations[0].checksum },
    { version: 2, checksum: null },
  ]), []);
  assert.deepEqual(checkAppliedMigrations(migrations, []), []);
});

test('shipped migrations are a consistent sequence including checksums', () => {
  const directory = new URL('../db/migrations/', import.meta.url);
  const migrations = validateMigrationFiles(readdirSync(directory).map(name => ({
    name,
    content: name.endsWith('.sql') ? readFileSync(new URL(name, directory), 'utf8') : '',
  })));
  assert.equal(migrations[migrations.length - 1].version, migrations.length);
  const checksumMigration = migrations.find(migration => migration.version === 63);
  assert.match(checksumMigration.content, /ADD COLUMN IF NOT EXISTS checksum text/);
  const runner = readFileSync(new URL('../scripts/migrate.mjs', import.meta.url), 'utf8');
  assert.match(runner, /lock_timeout=10000/, 'advisory lock must time out, not queue forever');
  assert.match(runner, /applied\.checksum IS NULL/, 'backfill never overwrites a stored checksum');
});
