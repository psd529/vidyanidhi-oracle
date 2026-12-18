import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Loan products + insurance-at-disbursement (migrations 068/069) against a
// real, disposable PostgreSQL database. Run with e.g.
//   VIDYANIDHI_LOAN_TEST_DB=vidyanidhi_test_loan PGHOST=127.0.0.1 PGPORT=55433 \
//   PGUSER=postgres VIDYANIDHI_PSQL_BIN=/path/to/psql \
//   node --test test/loan-products.test.mjs
const database = process.env.VIDYANIDHI_LOAN_TEST_DB;
const migrations = new URL('../db/migrations/', import.meta.url);

test('loan products, insurance cash at disbursement, allocation rules', {skip:!database}, () => {
  assert.match(database, /^vidyanidhi_test_[a-z0-9_]+$/, 'Use a disposable test database');
  const sql = input => execFileSync(process.env.VIDYANIDHI_PSQL_BIN || 'psql',
    ['-X', '-w', '-Atq', '-v', 'ON_ERROR_STOP=1', '-d', database],
    { input, encoding:'utf8', timeout:30000 }).trim();
  assert.equal(sql("SELECT to_regnamespace('vidyanidhi') IS NULL;"), 't', 'Test database must be empty');
  const files = readdirSync(migrations).filter(file => /^\d{3}_.+\.sql$/.test(file)).sort();
  for (const file of files) sql(readFileSync(new URL(file, migrations), 'utf8'));
  assert.equal(sql('SELECT max(version) FROM vidyanidhi.schema_migrations;'), '71');
  assert.equal(sql('SELECT count(*) FROM vidyanidhi.schema_migrations WHERE version=65;'), '0',
    '065 stays reserved for the D1 branch');

  // Seed: society (products seeded by trigger), admin (approves daily),
  // manager, officer, member, assignment, posted opening cash.
  sql(`
    INSERT INTO vidyanidhi.societies(name) VALUES ('Loan test');
    INSERT INTO vidyanidhi.staff_accounts(society_id,username,password_hash,role,enabled,password_change_required)
      VALUES (1,'admin@example.test','fixture','admin',true,false),
             (1,'manager@example.test','fixture','manager',true,false),
             (1,'officer@example.test','fixture','credit_officer',true,false);
    INSERT INTO vidyanidhi.members(society_id,member_number,full_name) VALUES (1,'LOAN-1','Loan Member');
    INSERT INTO vidyanidhi.member_assignments(society_id,member_id,officer_id) VALUES (1,1,3);
    INSERT INTO vidyanidhi.ledger_accounts(society_id,code,label,account_kind)
      VALUES (1,'cash_on_hand','Cash','asset'),(1,'opening_equity','Opening','equity')
      ON CONFLICT DO NOTHING;
    INSERT INTO vidyanidhi.journal_entries(society_id,entry_day,memo,created_by)
      VALUES (1,(clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date,'Opening cash',1);
    INSERT INTO vidyanidhi.journal_lines(society_id,journal_id,line_number,account_code,side,amount_bdt)
      VALUES (1,1,1,'cash_on_hand','debit',100000),(1,1,2,'opening_equity','credit',100000);
    UPDATE vidyanidhi.journal_entries SET posted_at=clock_timestamp() WHERE id=1;
  `);
  assert.equal(sql("SELECT enabled FROM vidyanidhi.loan_products WHERE frequency='daily';"), 't');
  assert.equal(sql("SELECT count(*) FROM vidyanidhi.loan_products WHERE frequency IN ('weekly','monthly') AND NOT enabled AND installment_count IS NULL;"), '2',
    'Q1: weekly/monthly rules undecided, no invented numbers');

  const today = sql("SELECT (clock_timestamp() AT TIME ZONE 'Asia/Dhaka')::date;");
  const submit = (request, amount, frequency) => sql(
    `SELECT vidyanidhi.submit_loan_application(1,3,1,'${request}'::uuid,${amount},'Test purpose','${frequency}');`);

  // T7: weekly application refused while rules are undecided.
  assert.throws(() => submit('00000000-0000-4000-8000-000000000101', 10000, 'weekly'), /22023|not decided/);

  // T8: same request twice = one application.
  const app1 = submit('00000000-0000-4000-8000-000000000102', 10000, 'daily');
  assert.equal(submit('00000000-0000-4000-8000-000000000102', 10000, 'daily'), app1);
  assert.equal(sql('SELECT count(*) FROM vidyanidhi.loan_applications;'), '1');
  sql(`SELECT vidyanidhi.review_loan_application(1,2,${app1},'approved','');`);

  // T3: disbursement without insurance cash tick is refused, no journal.
  assert.throws(() => sql(`SELECT vidyanidhi.disburse_loan(1,2,${app1},'${today}'::date,false);`),
    /22023|Insurance/);
  assert.equal(sql('SELECT count(*) FROM vidyanidhi.disbursed_loans;'), '0');

  // T1 + T4: disburse 10,000 daily.
  const journal = sql(`SELECT vidyanidhi.disburse_loan(1,2,${app1},'${today}'::date,true);`);
  assert.equal(sql(`SELECT count(*) FROM vidyanidhi.loan_installments WHERE application_id=${app1};`), '112');
  assert.equal(sql(`SELECT sum(principal_bdt+profit_bdt) FROM vidyanidhi.loan_installments WHERE application_id=${app1};`), '11200.00');
  assert.equal(sql(`SELECT min(principal_bdt+profit_bdt)||'/'||max(principal_bdt+profit_bdt) FROM vidyanidhi.loan_installments WHERE application_id=${app1};`), '100.00/100.00');
  assert.equal(sql(`SELECT profit_bdt||'/'||emergency_fund_bdt||'/'||cycle_no||'/'||(insurance_collected_at IS NOT NULL) FROM vidyanidhi.disbursed_loans WHERE application_id=${app1};`),
    '1200.00/175.00/1/true');
  // One journal: cash -10000 +175, fund +175, balanced.
  assert.equal(sql(`SELECT sum(CASE WHEN side='debit' THEN amount_bdt ELSE -amount_bdt END) FROM vidyanidhi.journal_lines WHERE journal_id=${journal} AND account_code='cash_on_hand';`), '-9825.00');
  assert.equal(sql(`SELECT sum(CASE WHEN side='credit' THEN amount_bdt ELSE -amount_bdt END) FROM vidyanidhi.journal_lines WHERE journal_id=${journal} AND account_code='emergency_fund_payable';`), '175.00');
  // T8: disburse retry returns same journal, no duplicate.
  assert.equal(sql(`SELECT vidyanidhi.disburse_loan(1,2,${app1},'${today}'::date,true);`), journal);
  assert.equal(sql('SELECT count(*) FROM vidyanidhi.disbursed_loans;'), '1');

  // T5/T6: collection split against the 100 installment (live posting).
  const collect = (request, amount) => sql(
    `SELECT vidyanidhi.record_member_collection(1,3,1,'${request}'::uuid,${amount},'regular','desktop',3);`);
  const split = receipt => sql(
    `SELECT coalesce((SELECT sum(amount_bdt) FROM vidyanidhi.loan_receipt_postings WHERE collection_id=${receipt}),0)||'/'||` +
    `coalesce((SELECT sum(l.amount_bdt) FROM vidyanidhi.journal_lines l JOIN vidyanidhi.journal_entries j ON (j.society_id,j.id)=(l.society_id,l.journal_id) WHERE j.collection_id=${receipt} AND l.account_code='member_savings_payable' AND l.side='credit'),0);`);
  assert.equal(split(collect('00000000-0000-4000-8000-000000000103', 99)), '0/99.00', 'T5: 99 all to savings');
  assert.equal(split(collect('00000000-0000-4000-8000-000000000104', 101)), '100.00/1.00', 'T6: 101 = 100 installment + 1 savings');

  // T2: uneven amount schedule sums exactly (second member/loan).
  sql(`INSERT INTO vidyanidhi.members(society_id,member_number,full_name) VALUES (1,'LOAN-2','Second Member');
       INSERT INTO vidyanidhi.member_assignments(society_id,member_id,officer_id) VALUES (1,2,3);`);
  const app2 = sql(`SELECT vidyanidhi.submit_loan_application(1,3,2,'00000000-0000-4000-8000-000000000105'::uuid,12345,'Test purpose','daily');`);
  sql(`SELECT vidyanidhi.review_loan_application(1,2,${app2},'approved','');`);
  sql(`SELECT vidyanidhi.disburse_loan(1,2,${app2},'${today}'::date,true);`);
  assert.equal(sql(`SELECT sum(principal_bdt+profit_bdt)||'/'||sum(principal_bdt) FROM vidyanidhi.loan_installments WHERE application_id=${app2};`),
    '13826.40/12345.00');

  // T9: closed days shift/skip, no duplicate due dates.
  assert.equal(sql('SELECT count(*) FROM (SELECT application_id,due_on FROM vidyanidhi.loan_installments GROUP BY 1,2 HAVING count(*)>1) dup;'), '0');
  sql(`INSERT INTO vidyanidhi.members(society_id,member_number,full_name) VALUES (1,'LOAN-3','Third Member');
       INSERT INTO vidyanidhi.member_assignments(society_id,member_id,officer_id) VALUES (1,3,3);
       INSERT INTO vidyanidhi.calendar_days(society_id,day,closed,changed_by)
         SELECT 1,'${today}'::date+n,true,1 FROM generate_series(1,10) n
         ON CONFLICT (society_id,day) DO UPDATE SET closed=true;`);
  const app3 = sql(`SELECT vidyanidhi.submit_loan_application(1,3,3,'00000000-0000-4000-8000-000000000106'::uuid,5000,'Test purpose','daily');`);
  sql(`SELECT vidyanidhi.review_loan_application(1,2,${app3},'approved','');`);
  sql(`SELECT vidyanidhi.disburse_loan(1,2,${app3},'${today}'::date,true);`);
  assert.equal(sql(`SELECT count(*)||'/'||min(due_on) FROM vidyanidhi.loan_installments WHERE application_id=${app3};`),
    `112/${sql(`SELECT '${today}'::date+11;`)}`, 'T9: first due after the closed stretch');

  // Trial balance: every posted journal balances.
  assert.equal(sql(`SELECT count(*) FROM (SELECT j.id FROM vidyanidhi.journal_entries j
    JOIN vidyanidhi.journal_lines l ON (l.society_id,l.journal_id)=(j.society_id,j.id)
    WHERE j.posted_at IS NOT NULL GROUP BY j.id
    HAVING sum(CASE l.side WHEN 'debit' THEN l.amount_bdt ELSE -l.amount_bdt END)<>0) bad;`), '0');
  // cycle_no has no gaps/dupes per member.
  assert.equal(sql(`SELECT count(*) FROM (SELECT member_id,cycle_no FROM vidyanidhi.disbursed_loans
    GROUP BY 1,2 HAVING count(*)>1) dup;`), '0');
});
