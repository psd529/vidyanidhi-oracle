import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Expense approval (migration 070) against a real, disposable PostgreSQL
// database. Run with e.g.
//   VIDYANIDHI_EXPENSE_TEST_DB=vidyanidhi_test_expense PGHOST=127.0.0.1 \
//   PGPORT=55433 PGUSER=postgres VIDYANIDHI_PSQL_BIN=/path/to/psql \
//   node --test test/expense-db.test.mjs
const database = process.env.VIDYANIDHI_EXPENSE_TEST_DB;
const migrations = new URL('../db/migrations/', import.meta.url);

test('expense maker-checker: limit, approval, reject, reverse, idempotency, cash guard',
  {skip:!database}, () => {
  assert.match(database, /^vidyanidhi_test_[a-z0-9_]+$/, 'Use a disposable test database');
  const sql = input => execFileSync(process.env.VIDYANIDHI_PSQL_BIN || 'psql',
    ['-X', '-w', '-Atq', '-v', 'ON_ERROR_STOP=1', '-d', database],
    { input, encoding:'utf8', timeout:30000 }).trim();
  assert.equal(sql("SELECT to_regnamespace('vidyanidhi') IS NULL;"), 't', 'Test database must be empty');
  const files = readdirSync(migrations).filter(file => /^\d{3}_.+\.sql$/.test(file)).sort();
  for (const file of files) sql(readFileSync(new URL(file, migrations), 'utf8'));
  assert.equal(sql('SELECT max(version) FROM vidyanidhi.schema_migrations;'), '72');
  assert.equal(sql('SELECT count(*) FROM vidyanidhi.schema_migrations WHERE version=65;'), '0',
    '065 stays reserved for the D1 branch');

  sql(`
    INSERT INTO vidyanidhi.societies(name) VALUES ('Expense test');
    INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required)
      VALUES (1,'admin@example.test','fixture','admin',true,false),
             (1,'manager@example.test','fixture','manager',true,false),
             (1,'officer@example.test','fixture','credit_officer',true,false);
    INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind)
      VALUES (1,'cash_on_hand','Cash','asset'),(1,'bank_balance','Bank','asset'),
             (1,'opening_equity','Opening','equity') ON CONFLICT DO NOTHING;
    INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
      VALUES (1,(clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date,'Opening',1);
    INSERT INTO vidyanidhi.journal_lines(society_id,journal_id,line_number,account_code,side,amount_bdt)
      VALUES (1,1,1,'cash_on_hand','debit',20000),(1,1,2,'bank_balance','debit',30000),
             (1,1,3,'opening_equity','credit',50000);
    UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE id=1;
  `);
  const today = sql("SELECT (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date;");
  const uuid = n => `'00000000-0000-4000-8000-${String(n).padStart(12,'0')}'::uuid`;
  const record = (actor, n, amount, method = 'cash', account = 'expense_5101_rent', day = today) =>
    sql(`SELECT vidyanidhi.record_expense(1,${actor},${uuid(n)},'${day}'::date,'${account}','${method}',${amount},'পরীক্ষা খরচ');`);
  const status = id => sql(`SELECT status FROM vidyanidhi.expense_vouchers WHERE id=${id};`);
  const journalOf = id => sql(`SELECT coalesce(journal_id::text,'') FROM vidyanidhi.expense_vouchers WHERE id=${id};`);
  const balance = code => sql(`SELECT round(coalesce(sum(CASE WHEN l.side='debit'
    THEN l.amount_bdt ELSE -l.amount_bdt END),0),2)::text
    FROM vidyanidhi.journal_lines l JOIN vidyanidhi.journal_entries j ON j.id=l.journal_id
    WHERE j.posted_at IS NOT NULL AND l.account_code='${code}';`);

  // Credit officers cannot record expenses at all.
  assert.throws(() => record(3, 1, 100), /42501|Admin or manager/);

  // Exactly ৳5,000 posts directly with a balanced journal.
  const direct = record(2, 2, '5000');
  assert.equal(status(direct), 'posted');
  assert.ok(journalOf(direct));
  assert.equal(sql(`SELECT sum(amount_bdt) FILTER (WHERE side='debit')=
    sum(amount_bdt) FILTER (WHERE side='credit') FROM vidyanidhi.journal_lines
    WHERE journal_id=${journalOf(direct)};`), 't');
  assert.equal(balance('cash_on_hand'), '15000.00');

  // Duplicate request_id: same figures return the same voucher, different
  // figures are refused; no second journal either way.
  assert.equal(record(2, 2, '5000'), direct);
  assert.throws(() => record(2, 2, '4999'), /23505|already used/);
  assert.equal(sql('SELECT count(*) FROM vidyanidhi.expense_vouchers;'), '1');

  // ৳5,000.01 stays pending with no journal; the requester cannot approve
  // or reject it; a different admin approves and only then it posts.
  const pending = record(2, 3, '5000.01', 'bank', 'expense_5102_salary');
  assert.equal(status(pending), 'pending');
  assert.equal(journalOf(pending), '');
  assert.throws(() => sql(`SELECT vidyanidhi.approve_expense(1,2,${pending});`), /P0011|cannot approve/);
  assert.throws(() => sql(`SELECT vidyanidhi.reject_expense(1,2,${pending},'কারণ');`), /P0011|cannot decide/);
  const approvedJournal = sql(`SELECT vidyanidhi.approve_expense(1,1,${pending});`);
  assert.equal(status(pending), 'posted');
  assert.equal(journalOf(pending), approvedJournal);
  assert.equal(balance('bank_balance'), '24999.99');
  // Approving again as the same approver is idempotent.
  assert.equal(sql(`SELECT vidyanidhi.approve_expense(1,1,${pending});`), approvedJournal);

  // Reject needs a reason, posts no journal, and is final.
  const toReject = record(1, 4, '9000');
  assert.throws(() => sql(`SELECT vidyanidhi.reject_expense(1,2,${toReject},'  ');`), /22023|reason/);
  sql(`SELECT vidyanidhi.reject_expense(1,2,${toReject},'বাজেট নেই');`);
  assert.equal(status(toReject), 'rejected');
  assert.equal(journalOf(toReject), '');
  assert.throws(() => sql(`SELECT vidyanidhi.approve_expense(1,2,${toReject});`), /23505|already decided/);

  // Insufficient cash refuses the direct post and leaves no voucher behind:
  // drain the till with direct posts first, then one taka too many.
  const drain = record(2, 6, '5000');
  assert.equal(status(drain), 'posted');
  assert.equal(balance('cash_on_hand'), '10000.00');
  const drain2 = record(2, 7, '5000');
  assert.equal(balance('cash_on_hand'), '5000.00');
  const drain3 = record(2, 8, '5000');
  assert.equal(balance('cash_on_hand'), '0.00');
  assert.throws(() => record(2, 9, '1'), /P0001|Insufficient/);
  assert.equal(sql(`SELECT count(*) FROM vidyanidhi.expense_vouchers WHERE request_id=${uuid(9)};`), '0');

  // Reverse: mirror journal on a new voucher, original marked reversed and
  // never deleted; cash comes back. Reason is mandatory, once only.
  assert.throws(() => sql(`SELECT vidyanidhi.reverse_expense(1,1,${direct},${uuid(10)},'');`), /22023|reason/);
  const reversal = sql(`SELECT vidyanidhi.reverse_expense(1,1,${direct},${uuid(10)},'ভুল এন্ট্রি');`);
  assert.equal(status(direct), 'reversed');
  assert.equal(status(reversal), 'posted');
  assert.equal(sql(`SELECT reverses_id FROM vidyanidhi.expense_vouchers WHERE id=${reversal};`), direct);
  assert.equal(balance('cash_on_hand'), '5000.00');
  assert.equal(sql(`SELECT vidyanidhi.reverse_expense(1,1,${direct},${uuid(10)},'ভুল এন্ট্রি');`), reversal,
    'same reversal request is idempotent');
  assert.throws(() => sql(`SELECT vidyanidhi.reverse_expense(1,1,${direct},${uuid(11)},'আবার');`),
    /23505|Only a posted/);
  assert.ok(journalOf(direct), 'original journal untouched');

  // Beat 54 (071): receipt photo stored with its type; the same request
  // with the same photo is idempotent, a different photo is refused.
  const photoA = "decode('89504e470d0a1a0a','hex')";
  const photoB = "decode('ffd8ffe0','hex')";
  const withPhoto = (photo, type) => sql(
    `SELECT vidyanidhi.record_expense(1,2,${uuid(20)},'${today}'::date,` +
    `'expense_other','bank',100,'রসিদসহ খরচ',${photo},'${type}');`);
  const receipt = withPhoto(photoA, 'image/png');
  assert.equal(status(receipt), 'posted');
  assert.equal(sql(`SELECT receipt_photo_type FROM vidyanidhi.expense_vouchers WHERE id=${receipt};`),
    'image/png');
  assert.equal(withPhoto(photoA, 'image/png'), receipt, 'same photo retry returns same voucher');
  assert.throws(() => withPhoto(photoB, 'image/jpeg'), /23505|already used/);
  assert.throws(() => sql(
    `SELECT vidyanidhi.record_expense(1,2,${uuid(21)},'${today}'::date,` +
    `'expense_other','bank',100,'ছবি ছাড়া ধরন',NULL,'image/png');`), /22023|Invalid/);
  // Guardian column (071) exists and is nullable for existing members.
  assert.equal(sql(`SELECT is_nullable FROM information_schema.columns
    WHERE table_schema='vidyanidhi' AND table_name='members' AND column_name='guardian_name';`), 'YES');

  // Backdating into a closed day is refused for record and approval alike.
  sql(`INSERT INTO vidyanidhi.cash_closings(society_id,business_day,expected_bdt,counted_bdt,closed_by)
       VALUES (1,'${today}'::date,5000,5000,2);`);
  assert.throws(() => record(2, 12, '100'), /23514|already closed/);

  // Audit trail carries all five expense events.
  const events = sql(`SELECT string_agg(DISTINCT event_type,',' ORDER BY event_type)
    FROM vidyanidhi.audit_events WHERE event_type LIKE 'expense_%';`);
  assert.equal(events,
    'expense_approved,expense_recorded,expense_rejected,expense_requested,expense_reversed');
});
