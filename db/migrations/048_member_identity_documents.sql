BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=48) THEN RETURN; END IF;
  CREATE TABLE vidyanidhi.member_identity_documents (
    society_id bigint NOT NULL, member_id bigint NOT NULL,
    front_type text NOT NULL CHECK(front_type IN ('image/jpeg','image/png')),
    front_bytes bytea NOT NULL CHECK(octet_length(front_bytes) BETWEEN 1 AND 4000000),
    back_type text NOT NULL CHECK(back_type IN ('image/jpeg','image/png')),
    back_bytes bytea NOT NULL CHECK(octet_length(back_bytes) BETWEEN 1 AND 4000000),
    PRIMARY KEY(society_id,member_id), FOREIGN KEY(society_id,member_id) REFERENCES vidyanidhi.members(society_id,id)
  );
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES(48);
END;
$migration$;
COMMIT;
