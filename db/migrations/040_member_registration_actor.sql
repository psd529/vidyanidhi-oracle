BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=40) THEN RETURN; END IF;
    ALTER TABLE vidyanidhi.members ADD COLUMN registered_by bigint,
      ADD FOREIGN KEY(society_id,registered_by) REFERENCES vidyanidhi.staff_accounts(society_id,id);
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (40);
END;
$migration$;
COMMIT;
