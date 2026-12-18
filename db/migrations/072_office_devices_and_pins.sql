BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=72) THEN RETURN; END IF;

    -- PIN officer switch on a marked office PC (storyboard note 5, beats
    -- 33-39 and 49-53). 065 stays reserved for the D1 arrears branch; 072
    -- is the next free version after 071. Run this BEFORE deploying the
    -- matching server code: session loading reads pin_setup_required and
    -- the PIN routes read these tables. Email/password login is unchanged;
    -- a PIN only switches between manager/credit_officer on a marked PC.
    --
    -- A marked device is a random browser token; only its sha256 is stored.
    -- Revoking a device (revoked_at) kills PIN switch on that PC at once.
    CREATE TABLE vidyanidhi.office_devices (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      society_id bigint NOT NULL,
      label text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 40),
      token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
      marked_by bigint NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      revoked_at timestamptz,
      UNIQUE (society_id,id),
      FOREIGN KEY (society_id,marked_by)
        REFERENCES vidyanidhi.staff_accounts(society_id,id)
    );
    CREATE INDEX office_devices_society_active
      ON vidyanidhi.office_devices(society_id) WHERE revoked_at IS NULL;

    -- One PIN per staff member (manager/credit_officer only; the server
    -- never issues one to an admin). pin_hash is the existing scrypt
    -- password format. A temporary PIN is 6 digits, expires in 24 hours,
    -- is shown once at issue time and is never stored or logged in plain
    -- text; the officer must replace it with their own 4-digit PIN before
    -- reaching the desk. Five wrong tries lock the PIN for 15 minutes.
    CREATE TABLE vidyanidhi.staff_pins (
      society_id bigint NOT NULL,
      staff_id bigint NOT NULL,
      pin_hash text NOT NULL,
      temporary boolean NOT NULL DEFAULT true,
      expires_at timestamptz,
      failed_count smallint NOT NULL DEFAULT 0 CHECK (failed_count BETWEEN 0 AND 5),
      locked_until timestamptz,
      issued_by bigint NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (society_id,staff_id),
      CHECK ((temporary AND expires_at IS NOT NULL)
          OR (NOT temporary AND expires_at IS NULL)),
      FOREIGN KEY (society_id,staff_id)
        REFERENCES vidyanidhi.staff_accounts(society_id,id) ON DELETE CASCADE,
      FOREIGN KEY (society_id,issued_by)
        REFERENCES vidyanidhi.staff_accounts(society_id,id)
    );

    -- Parked sessions: switching away (or the 3-minute auto-lock) parks the
    -- previous officer on this device so they can return with their PIN.
    -- At most 4 parked officers per device, each for at most 10 hours;
    -- the server evicts the oldest beyond that and logout clears them all.
    -- The parked row carries no token: returning always needs the PIN and
    -- always creates a fresh staff session.
    CREATE TABLE vidyanidhi.office_parked_sessions (
      society_id bigint NOT NULL,
      device_id bigint NOT NULL,
      staff_id bigint NOT NULL,
      parked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      expires_at timestamptz NOT NULL,
      PRIMARY KEY (device_id,staff_id),
      FOREIGN KEY (society_id,device_id)
        REFERENCES vidyanidhi.office_devices(society_id,id) ON DELETE CASCADE,
      FOREIGN KEY (society_id,staff_id)
        REFERENCES vidyanidhi.staff_accounts(society_id,id) ON DELETE CASCADE
    );
    CREATE INDEX office_parked_sessions_expiry
      ON vidyanidhi.office_parked_sessions(expires_at);

    -- A session created from a temporary PIN may only set the officer's
    -- own PIN (or log out) until this flag clears; it never reaches the
    -- desk, collection or any other office page.
    ALTER TABLE vidyanidhi.staff_sessions
      ADD COLUMN pin_setup_required boolean NOT NULL DEFAULT false;

    -- Full event list from 070 (the latest list, checked with
    -- grep "event_type IN" db/migrations/*.sql) plus the five PIN/device
    -- events; nothing dropped. officer_switched, pin_set, pin_reset and
    -- pin_login_failed were already in the list.
    ALTER TABLE vidyanidhi.audit_events DROP CONSTRAINT audit_events_event_type_check;
    ALTER TABLE vidyanidhi.audit_events ADD CHECK(event_type IN (
      'collection_recorded','savings_posted','loan_submitted','loan_approved','loan_rejected','cash_closed',
      'loan_second_approved','member_status_changed','member_deleted',
      'staff_signed_in','staff_signed_out','staff_locked','officer_created','permission_changed',
      'pin_set','pin_reset','pin_login_failed','officer_switched','officer_switch',
      'officer_password_reset','officer_disabled','officer_enabled',
      'settlement_proposed','settlement_approved','settlement_rejected',
      'expense_recorded','expense_requested','expense_approved','expense_rejected','expense_reversed',
      'office_device_marked','office_device_revoked','pin_issued','pin_locked','pin_unlocked'
    ));

    REVOKE ALL ON TABLE vidyanidhi.office_devices FROM PUBLIC;
    REVOKE ALL ON TABLE vidyanidhi.staff_pins FROM PUBLIC;
    REVOKE ALL ON TABLE vidyanidhi.office_parked_sessions FROM PUBLIC;

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (72);
END;
$migration$;
COMMIT;
