BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=21) THEN RETURN; END IF;
    CREATE TABLE vidyanidhi.term_deposit_contracts (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      society_id bigint NOT NULL,
      member_id bigint NOT NULL,
      kind text NOT NULL CHECK (kind IN ('dps','fdr')),
      reference text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 60),
      opened_on date NOT NULL,
      matures_on date NOT NULL CHECK (matures_on > opened_on),
      contract_amount numeric(14,2) NOT NULL CHECK (contract_amount > 0),
      recorded_by bigint NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (society_id,kind,reference),
      FOREIGN KEY (society_id,member_id) REFERENCES vidyanidhi.members(society_id,id),
      FOREIGN KEY (society_id,recorded_by) REFERENCES vidyanidhi.staff_accounts(society_id,id)
    );
    CREATE INDEX term_deposit_recent ON vidyanidhi.term_deposit_contracts(society_id,kind,id DESC);
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (21);
END;
$migration$;
COMMIT;
