BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
DECLARE
    target_constraint text;
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 71) THEN
        RETURN;
    END IF;

    SELECT conname INTO STRICT target_constraint
    FROM pg_constraint
    WHERE conrelid = 'vidyanidhi.photo_transfers'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%kind = ''nid''% = (target_id IS NULL)%';

    EXECUTE format('ALTER TABLE vidyanidhi.photo_transfers DROP CONSTRAINT %I', target_constraint);
    ALTER TABLE vidyanidhi.photo_transfers
        ADD COLUMN profile_flow boolean NOT NULL DEFAULT false,
        ADD CONSTRAINT photo_transfer_target_scope CHECK (
            (kind IN ('member', 'officer') AND target_id IS NOT NULL)
            OR (kind = 'nid' AND (target_id IS NOT NULL) = profile_flow)
        ),
        ADD CONSTRAINT photo_transfer_profile_kind CHECK (NOT profile_flow OR kind IN ('member', 'nid'));

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (71);
END;
$migration$;

COMMIT;
