BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=22) THEN RETURN; END IF;
    CREATE TABLE vidyanidhi.term_deposit_policies (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      society_id bigint NOT NULL,
      recorded_by bigint NOT NULL,
      kind text NOT NULL CHECK (kind IN ('dps','fdr')),
      annual_rate numeric(5,2) NOT NULL CHECK (annual_rate BETWEEN 0 AND 100),
      term_months integer NOT NULL CHECK (term_months BETWEEN 1 AND 600),
      early_mode text NOT NULL CHECK (early_mode IN ('blocked','principal_only','manual')),
      early_note text NOT NULL CHECK (char_length(early_note)<=500 AND (early_mode<>'manual' OR btrim(early_note)<>'')),
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      FOREIGN KEY (society_id,recorded_by) REFERENCES vidyanidhi.staff_accounts(society_id,id)
    );
    CREATE INDEX term_deposit_policy_recent ON vidyanidhi.term_deposit_policies(society_id,kind,id DESC);
    CREATE TRIGGER term_deposit_policy_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON vidyanidhi.term_deposit_policies
        FOR EACH STATEMENT EXECUTE FUNCTION vidyanidhi.audit_append_only();
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (22);
END;
$migration$;
COMMIT;
