import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const database = process.env.VIDYANIDHI_TEST_DB;
const migrations = new URL('../db/migrations/', import.meta.url);

test('apply all migrations to a fresh database and verify receipt and ledger invariants', {skip:!database}, () => {
  assert.match(database, /^vidyanidhi_test_[a-z0-9_]+$/, 'Use a disposable test database');
  const sql = input => execFileSync('psql',['-X','-w','-Atq','-v','ON_ERROR_STOP=1','-d',database],
    { input, encoding:'utf8', timeout:30000 }).trim();
  assert.equal(sql("SELECT to_regnamespace('vidyanidhi') IS NULL;"), 't', 'Test database must be empty');
  const files = readdirSync(migrations).filter(file => /^\d{3}_.+\.sql$/.test(file)).sort();
  for (const file of files) sql(readFileSync(new URL(file,migrations),'utf8'));
  assert.equal(Number(sql('SELECT count(*) FROM vidyanidhi.schema_migrations;')), files.length);
  sql(readFileSync(new URL('./collection-fixture.sql',import.meta.url),'utf8'));
});
