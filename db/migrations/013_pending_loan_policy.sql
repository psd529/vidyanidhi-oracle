BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 13) THEN RETURN; END IF;
    CREATE FUNCTION vidyanidhi.require_approved_loan_posting_policy() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog AS $policy$
    BEGIN
        RAISE EXCEPTION 'Loan posting policy is awaiting approval' USING ERRCODE='55000';
    END;
    $policy$;
    CREATE TRIGGER loan_disbursement_requires_policy
        BEFORE INSERT ON vidyanidhi.disbursed_loans
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.require_approved_loan_posting_policy();
    CREATE TRIGGER loan_receipt_requires_policy
        BEFORE INSERT ON vidyanidhi.loan_receipt_postings
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.require_approved_loan_posting_policy();
    REVOKE ALL ON FUNCTION vidyanidhi.require_approved_loan_posting_policy() FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (13);
END;
$migration$;
COMMIT;
