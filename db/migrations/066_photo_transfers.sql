BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=66) THEN
        RETURN;
    END IF;

    -- QR photo transfers live in the database, not process memory, so an
    -- app restart between the phone upload and the desktop confirm no
    -- longer loses the photo. Only SHA-256 hashes of the bearer key and
    -- the phone thumbnail token are stored; the raw keys exist solely in
    -- the URLs handed to the officer's browser and phone. The transfer
    -- belongs to one staff session: deleting that session (logout, idle
    -- lock, password change, officer disable) cascades the transfer away.
    CREATE TABLE vidyanidhi.photo_transfers (
        token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
        society_id bigint NOT NULL,
        staff_id bigint NOT NULL,
        session_token_hash text NOT NULL
            REFERENCES vidyanidhi.staff_sessions(token_hash) ON DELETE CASCADE,
        kind text NOT NULL CHECK (kind IN ('member','officer','nid')),
        -- NID transfers have no target yet (the member is not registered);
        -- profile transfers always name their member/officer.
        target_id bigint CHECK (target_id IS NULL OR target_id > 0),
        phone_seen_at timestamptz,
        photo_bytes bytea,
        photo_type text,
        back_bytes bytea,
        back_type text,
        thumb_token_hash text CHECK (
            thumb_token_hash IS NULL OR thumb_token_hash ~ '^[0-9a-f]{64}$'),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        expires_at timestamptz NOT NULL,
        consumed_at timestamptz,
        CHECK ((kind = 'nid') = (target_id IS NULL)),
        CHECK (expires_at > created_at),
        CHECK (consumed_at IS NULL OR consumed_at >= created_at),
        -- A side's bytes and type always arrive and leave together, are
        -- only ever JPEG/PNG, and respect the same size caps the upload
        -- handler enforces (profile 500000 bytes, NID 4 MB per side).
        CHECK ((photo_bytes IS NULL) = (photo_type IS NULL)),
        CHECK (photo_type IS NULL OR photo_type IN ('image/jpeg','image/png')),
        CHECK (photo_bytes IS NULL OR (
            octet_length(photo_bytes) > 0
            AND octet_length(photo_bytes) <= CASE WHEN kind = 'nid' THEN 4000000 ELSE 500000 END)),
        CHECK ((back_bytes IS NULL) = (back_type IS NULL)),
        CHECK (back_type IS NULL OR back_type IN ('image/jpeg','image/png')),
        CHECK (back_bytes IS NULL OR (
            octet_length(back_bytes) > 0 AND octet_length(back_bytes) <= 4000000)),
        -- The back side exists only for NID, and only after the front.
        CHECK (back_bytes IS NULL OR (kind = 'nid' AND photo_bytes IS NOT NULL)),
        -- Consuming a transfer destroys the uploaded bytes in the same
        -- update; a consumed row can never carry a photo again.
        CHECK (consumed_at IS NULL OR (
            photo_bytes IS NULL AND back_bytes IS NULL AND thumb_token_hash IS NULL)),
        FOREIGN KEY (society_id,staff_id)
            REFERENCES vidyanidhi.staff_accounts(society_id,id) ON DELETE CASCADE
    );
    -- One live transfer per office session, exactly as the in-memory map
    -- enforced; starting a new QR replaces the session's previous one.
    CREATE UNIQUE INDEX photo_transfers_one_live_per_session
        ON vidyanidhi.photo_transfers(session_token_hash) WHERE consumed_at IS NULL;
    CREATE INDEX photo_transfers_expiry ON vidyanidhi.photo_transfers(expires_at);
    REVOKE ALL ON vidyanidhi.photo_transfers FROM PUBLIC;

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (66);
END;
$migration$;

COMMIT;
