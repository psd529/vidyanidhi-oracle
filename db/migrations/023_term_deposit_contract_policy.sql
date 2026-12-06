BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=23) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.term_deposit_policies ADD UNIQUE (society_id,kind,id);
    ALTER TABLE vidyanidhi.term_deposit_contracts ADD COLUMN policy_id bigint,
        ADD FOREIGN KEY (society_id,kind,policy_id) REFERENCES vidyanidhi.term_deposit_policies(society_id,kind,id);
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (23);
END;
$migration$;
COMMIT;
