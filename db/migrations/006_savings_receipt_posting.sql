BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 6) THEN RETURN; END IF;

    CREATE TABLE vidyanidhi.savings_accounts (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        society_id bigint NOT NULL,
        member_id bigint NOT NULL,
        label text NOT NULL CHECK (label = btrim(label) AND char_length(label) BETWEEN 1 AND 80),
        daily_target_bdt numeric NOT NULL DEFAULT 50 CHECK (daily_target_bdt >= 0
            AND daily_target_bdt < 1000000000000 AND daily_target_bdt = round(daily_target_bdt, 2)),
        opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        closed_at timestamptz CHECK (closed_at IS NULL OR closed_at >= opened_at),
        UNIQUE (society_id, id),
        FOREIGN KEY (society_id, member_id) REFERENCES vidyanidhi.members(society_id, id)
    );

    CREATE INDEX savings_accounts_by_member ON vidyanidhi.savings_accounts(society_id, member_id, id);

    CREATE TABLE vidyanidhi.savings_receipt_postings (
        society_id bigint NOT NULL,
        collection_id bigint NOT NULL,
        savings_account_id bigint NOT NULL,
        journal_id bigint NOT NULL,
        PRIMARY KEY (society_id, collection_id),
        UNIQUE (society_id, journal_id),
        FOREIGN KEY (society_id, collection_id) REFERENCES vidyanidhi.member_collections(society_id, id),
        FOREIGN KEY (society_id, savings_account_id) REFERENCES vidyanidhi.savings_accounts(society_id, id),
        FOREIGN KEY (society_id, journal_id) REFERENCES vidyanidhi.journal_entries(society_id, id)
    );

    CREATE INDEX savings_receipts_by_account
        ON vidyanidhi.savings_receipt_postings(society_id, savings_account_id);

    CREATE FUNCTION vidyanidhi.post_savings_receipt(
        p_society_id bigint, p_admin_id bigint, p_collection_id bigint, p_savings_account_id bigint
    ) RETURNS bigint
    LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi
    AS $posting$
    DECLARE
        receipt_member bigint;
        receipt_amount numeric;
        receipt_day date;
        prior_account bigint;
        result_journal bigint;
    BEGIN
        PERFORM 1 FROM vidyanidhi.staff_accounts AS actor
        WHERE actor.society_id = p_society_id AND actor.id = p_admin_id
          AND actor.enabled AND NOT actor.password_change_required AND actor.role = 'admin'
        FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'An active administrator must post savings' USING ERRCODE = '42501';
        END IF;

        -- Lock the source receipt so simultaneous retries cannot create a second journal.
        SELECT a.member_id, c.amount_bdt, (c.recorded_at AT TIME ZONE 'Asia/Dhaka')::date
        INTO receipt_member, receipt_amount, receipt_day
        FROM vidyanidhi.member_collections AS c
        JOIN vidyanidhi.member_assignments AS a ON (a.society_id, a.id) = (c.society_id, c.assignment_id)
        WHERE c.society_id = p_society_id AND c.id = p_collection_id
        FOR UPDATE OF c;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Collection receipt not found' USING ERRCODE = '22023';
        END IF;

        SELECT p.savings_account_id, p.journal_id INTO prior_account, result_journal
        FROM vidyanidhi.savings_receipt_postings AS p
        WHERE p.society_id = p_society_id AND p.collection_id = p_collection_id;
        IF FOUND THEN
            IF prior_account IS DISTINCT FROM p_savings_account_id THEN
                RAISE EXCEPTION 'Receipt already posted to another savings account' USING ERRCODE = '23505';
            END IF;
            RETURN result_journal;
        END IF;

        PERFORM 1 FROM vidyanidhi.savings_accounts AS s
        WHERE s.society_id = p_society_id AND s.id = p_savings_account_id
          AND s.member_id = receipt_member AND s.closed_at IS NULL
        FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'An open savings account for the receipt member is required' USING ERRCODE = '22023';
        END IF;

        INSERT INTO vidyanidhi.ledger_accounts (society_id, code, label, account_kind)
        VALUES (p_society_id, 'cash_on_hand', 'হাতে নগদ', 'asset'),
               (p_society_id, 'member_savings_payable', 'সদস্য সঞ্চয় দায়', 'liability')
        ON CONFLICT (society_id, code) DO NOTHING;
        IF (SELECT count(*) FROM vidyanidhi.ledger_accounts
            WHERE society_id = p_society_id AND (code, account_kind) IN
            (('cash_on_hand', 'asset'), ('member_savings_payable', 'liability'))) <> 2 THEN
            RAISE EXCEPTION 'Savings ledger accounts are not configured correctly' USING ERRCODE = '23514';
        END IF;

        INSERT INTO vidyanidhi.journal_entries (society_id, entry_day, memo, collection_id, created_by)
        VALUES (p_society_id, receipt_day, 'সঞ্চয় জমা', p_collection_id, p_admin_id)
        RETURNING id INTO result_journal;

        INSERT INTO vidyanidhi.journal_lines (society_id, journal_id, line_number, account_code, side, amount_bdt)
        VALUES (p_society_id, result_journal, 1, 'cash_on_hand', 'debit', receipt_amount),
               (p_society_id, result_journal, 2, 'member_savings_payable', 'credit', receipt_amount);

        UPDATE vidyanidhi.journal_entries SET posted_at = clock_timestamp()
        WHERE society_id = p_society_id AND id = result_journal;

        INSERT INTO vidyanidhi.savings_receipt_postings (society_id, collection_id, savings_account_id, journal_id)
        VALUES (p_society_id, p_collection_id, p_savings_account_id, result_journal);
        RETURN result_journal;
    END;
    $posting$;

    REVOKE ALL ON FUNCTION vidyanidhi.post_savings_receipt(bigint, bigint, bigint, bigint) FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (6);
END;
$migration$;

COMMIT;
