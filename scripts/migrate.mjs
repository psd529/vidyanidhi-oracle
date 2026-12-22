import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// A migration file is only trustworthy when its filename, the version it
// records in schema_migrations, and its place in the sequence all agree.
// Anything else stops the run with a clear error instead of silently
// reporting success over a drifted database.
export function migrationChecksum(content) {
  return createHash('sha256').update(content).digest('hex');
}

// Version 65 is reserved by the D1 arrears-allocation branch, which has
// not been applied to the live database. The photo-transfer migration
// therefore ships as 066 without reusing 65, and the sequence check
// below skips only this reserved version while its file is absent. Any
// other gap is still an error, and once the 065 file lands it takes its
// normal place in the sequence (applying before 066 on databases that
// have not seen it, guarded as already-applied on those that have).
export const RESERVED_MIGRATION_VERSIONS = new Set([65]);

export function validateMigrationFiles(entries) {
  const problems = [];
  const migrations = [];
  const seen = new Map();
  for (const { name, content } of entries) {
    if (!name.endsWith('.sql')) continue;
    const match = /^(\d{3})_.+\.sql$/.exec(name);
    if (!match) {
      problems.push(name + ': filename must look like NNN_name.sql');
      continue;
    }
    const version = Number(match[1]);
    if (seen.has(version)) {
      problems.push(name + ': duplicate migration version ' + version +
        ' (also ' + seen.get(version) + ')');
      continue;
    }
    seen.set(version, name);
    const declared = new Set([
      ...content.matchAll(/schema_migrations[^\n;]*?version\s*=\s*(\d+)/g),
      ...content.matchAll(/INSERT INTO vidyanidhi\.schema_migrations\s*\(version\)\s*VALUES\s*\(?\s*(\d+)/g),
    ].map(found => Number(found[1])));
    if (declared.size !== 1 || !declared.has(version)) {
      problems.push(name + ': filename version ' + version +
        ' does not match the version recorded inside the file (' +
        ([...declared].join(', ') || 'none') + ')');
      continue;
    }
    migrations.push({ name, version, content, checksum: migrationChecksum(content) });
  }
  migrations.sort((a, b) => a.version - b.version);
  let expected = 1;
  for (const migration of migrations) {
    while (RESERVED_MIGRATION_VERSIONS.has(expected) && migration.version !== expected) {
      expected++;
    }
    if (migration.version !== expected) {
      problems.push('migration sequence has a gap: expected version ' + expected +
        ', found ' + migration.version + ' (' + migration.name + ')');
    }
    expected = migration.version + 1;
  }
  if (problems.length) {
    throw new Error('Migration files are inconsistent:\n- ' + problems.join('\n- '));
  }
  return migrations;
}

// Compare what the database says it applied with what the code ships.
// Returns human-readable problems; an empty list means it is safe to run.
export function checkAppliedMigrations(migrations, applied) {
  const problems = [];
  const byVersion = new Map(migrations.map(migration => [migration.version, migration]));
  const codeMax = migrations.length ? migrations[migrations.length - 1].version : 0;
  for (const row of applied) {
    const migration = byVersion.get(row.version);
    if (!migration) {
      problems.push('database has applied migration ' + row.version +
        ' but the code only ships up to ' + codeMax +
        ' — the database is newer than this code, refusing to run');
    } else if (row.checksum && row.checksum !== migration.checksum) {
      problems.push(migration.name + ': file changed after it was applied ' +
        '(checksum mismatch) — applied migrations must never be edited');
    }
  }
  return problems;
}

function psql(database, args, input, cwd) {
  return execFileSync(process.env.VIDYANIDHI_PSQL_BIN || 'psql', ['-X', '-w', '-q', '-v', 'ON_ERROR_STOP=1',
    '-h', process.env.VIDYANIDHI_DB_HOST || '/var/run/postgresql',
    ...(process.env.VIDYANIDHI_DB_PORT ? ['-p', process.env.VIDYANIDHI_DB_PORT] : []),
    '-U', process.env.VIDYANIDHI_DB_USER || 'vidyanidhi', '-d', database, ...args],
  {
    input,
    cwd,
    encoding: 'utf8',
    // Migrations take an advisory lock; never queue behind a stuck run
    // forever — fail clearly after 10 seconds instead.
    env: { ...process.env, PGOPTIONS: '-c lock_timeout=10000' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
}

function appliedMigrations(database) {
  // Fresh database: no schema/table yet, nothing applied. The checksum
  // column only exists from migration 063; older databases simply have
  // no recorded checksums yet (see backfillChecksums).
  const state = psql(database, ['-A', '-t'], [
    "SELECT CASE WHEN to_regclass('vidyanidhi.schema_migrations') IS NULL THEN 'none'",
    "WHEN EXISTS (SELECT 1 FROM information_schema.columns",
    "WHERE table_schema='vidyanidhi' AND table_name='schema_migrations'",
    "AND column_name='checksum') THEN 'checksum' ELSE 'plain' END;",
  ].join(' ')).trim();
  if (state === 'none') return { rows: [], hasChecksum: false };
  const hasChecksum = state === 'checksum';
  const output = psql(database, ['-A', '-t', '-F', '|'],
    'SELECT version' + (hasChecksum ? ', coalesce(checksum, \'\')' : '') +
    ' FROM vidyanidhi.schema_migrations ORDER BY version;');
  const rows = output.split('\n').filter(Boolean).map(line => {
    const [version, checksum] = line.split('|');
    return { version: Number(version), checksum: checksum || null };
  });
  return { rows, hasChecksum };
}

function backfillChecksums(database, migrations) {
  // Trust-on-first-use for databases applied before checksums existed:
  // record the current file checksum where none is stored yet, so any
  // later edit of an applied migration is caught. Existing checksums are
  // never overwritten — a mismatch already stopped the run above.
  const values = migrations
    .map(migration => '(' + migration.version + ", '" + migration.checksum + "')")
    .join(',');
  psql(database, [], 'UPDATE vidyanidhi.schema_migrations AS applied SET checksum = known.checksum ' +
    'FROM (VALUES ' + values + ') AS known(version, checksum) ' +
    'WHERE applied.version = known.version AND applied.checksum IS NULL;');
}

export function runMigrations() {
  const database = process.env.VIDYANIDHI_DB_NAME;
  if (!database) {
    console.error('স্পষ্টভাবে VIDYANIDHI_DB_NAME সেট করুন।');
    process.exitCode = 2;
    return;
  }
  const directory = new URL('../db/migrations/', import.meta.url);
  let migrations;
  try {
    migrations = validateMigrationFiles(readdirSync(directory).map(name => ({
      name,
      content: name.endsWith('.sql') ? readFileSync(new URL(name, directory), 'utf8') : '',
    })));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  try {
    const problems = checkAppliedMigrations(migrations, appliedMigrations(database).rows);
    if (problems.length) {
      console.error('Migration drift detected, nothing was applied:\n- ' + problems.join('\n- '));
      process.exitCode = 1;
      return;
    }
    for (const migration of migrations) {
      psql(database, ['-f', migration.name], undefined, directory);
      console.log(migration.name);
    }
    // Migration 063 adds the checksum column; on a database that has not
    // reached it yet there is nothing to backfill into.
    if (appliedMigrations(database).hasChecksum) backfillChecksums(database, migrations);
  } catch {
    console.error('মাইগ্রেশন থেমেছে। উপরের PostgreSQL বার্তাটি দেখুন।');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMigrations();
}
