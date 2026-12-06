BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=26) THEN RETURN; END IF;
    CREATE TABLE vidyanidhi.monthly_payables (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      society_id bigint NOT NULL,
      recorded_by bigint NOT NULL,
      reference text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 60),
      creditor text NOT NULL CHECK (char_length(creditor) BETWEEN 1 AND 100),
      due_on date NOT NULL,
      principal numeric(14,2) NOT NULL CHECK (principal >= 0),
      expense numeric(14,2) NOT NULL CHECK (expense >= 0),
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CHECK (principal+expense > 0),
      UNIQUE (society_id,reference),
      FOREIGN KEY (society_id,recorded_by) REFERENCES vidyanidhi.staff_accounts(society_id,id)
    );
    CREATE INDEX monthly_payables_due ON vidyanidhi.monthly_payables(society_id,due_on,id);
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (26);
END;
$migration$;
COMMIT;
