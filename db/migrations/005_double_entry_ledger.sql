BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 5) THEN RETURN; END IF;

    ALTER TABLE vidyanidhi.member_collections
        ADD CONSTRAINT collection_society_receipt UNIQUE (society_id, id);

    CREATE TABLE vidyanidhi.ledger_accounts (
        society_id bigint REFERENCES vidyanidhi.societies(id),
        code text CHECK (code = btrim(code) AND code <> ''),
        label text NOT NULL CHECK (btrim(label) <> ''),
        account_kind text NOT NULL CHECK (account_kind IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
        PRIMARY KEY (society_id, code)
    );

    CREATE TABLE vidyanidhi.journal_entries (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        society_id bigint NOT NULL REFERENCES vidyanidhi.societies(id),
        entry_day date NOT NULL,
        memo text NOT NULL CHECK (btrim(memo) <> ''),
        collection_id bigint,
        created_by bigint NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        posted_at timestamptz,
        UNIQUE (society_id, id),
        UNIQUE (society_id, collection_id),
        FOREIGN KEY (society_id, created_by) REFERENCES vidyanidhi.staff_accounts (society_id, id),
        FOREIGN KEY (society_id, collection_id) REFERENCES vidyanidhi.member_collections (society_id, id)
    );

    CREATE TABLE vidyanidhi.journal_lines (
        society_id bigint NOT NULL,
        journal_id bigint NOT NULL,
        line_number integer CHECK (line_number > 0),
        account_code text NOT NULL,
        side text NOT NULL CHECK (side IN ('debit', 'credit')),
        amount_bdt numeric NOT NULL CHECK (amount_bdt > 0 AND amount_bdt < 1000000000000 AND amount_bdt = round(amount_bdt, 2)),
        PRIMARY KEY (society_id, journal_id, line_number),
        FOREIGN KEY (society_id, journal_id) REFERENCES vidyanidhi.journal_entries (society_id, id),
        FOREIGN KEY (society_id, account_code) REFERENCES vidyanidhi.ledger_accounts (society_id, code)
    );

    CREATE FUNCTION vidyanidhi.guard_journal_entry() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $entry$
    DECLARE
        lines bigint;
        accounts bigint;
        debits numeric;
        credits numeric;
    BEGIN
        IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.posted_at IS NOT NULL THEN
            RAISE EXCEPTION 'Posted journal entries are immutable' USING ERRCODE = '23514';
        END IF;
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        IF NEW.posted_at IS NULL THEN RETURN NEW; END IF;
        IF TG_OP = 'INSERT' OR NEW.id <> OLD.id OR NEW.society_id <> OLD.society_id THEN
            RAISE EXCEPTION 'Post a journal after its lines exist' USING ERRCODE = '23514';
        END IF;
        IF ROW(NEW.entry_day, NEW.memo, NEW.collection_id, NEW.created_by, NEW.created_at)
            IS DISTINCT FROM ROW(OLD.entry_day, OLD.memo, OLD.collection_id, OLD.created_by, OLD.created_at) THEN
            RAISE EXCEPTION 'Edit a draft separately before posting' USING ERRCODE = '23514';
        END IF;
        SELECT count(*), count(DISTINCT account_code),
            coalesce(sum(amount_bdt) FILTER (WHERE side = 'debit'), 0),
            coalesce(sum(amount_bdt) FILTER (WHERE side = 'credit'), 0)
        INTO lines, accounts, debits, credits FROM vidyanidhi.journal_lines
        WHERE society_id = NEW.society_id AND journal_id = NEW.id;
        IF lines < 2 OR accounts < 2 OR debits <= 0 OR debits <> credits THEN
            RAISE EXCEPTION 'Journal requires equal positive debits and credits across at least two accounts'
                USING ERRCODE = '23514';
        END IF;
        NEW.posted_at := clock_timestamp();
        RETURN NEW;
    END;
    $entry$;

    CREATE FUNCTION vidyanidhi.guard_journal_line() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $line$
    DECLARE
        parent_society bigint;
        parent_id bigint;
        parent_posted_at timestamptz;
    BEGIN
        IF TG_OP = 'UPDATE' AND (NEW.society_id, NEW.journal_id) IS DISTINCT FROM (OLD.society_id, OLD.journal_id) THEN
            RAISE EXCEPTION 'A line cannot move to another journal' USING ERRCODE = '23514';
        END IF;
        IF TG_OP = 'DELETE' THEN
            parent_society := OLD.society_id;
            parent_id := OLD.journal_id;
        ELSE
            parent_society := NEW.society_id;
            parent_id := NEW.journal_id;
        END IF;
        SELECT posted_at INTO parent_posted_at FROM vidyanidhi.journal_entries
        WHERE society_id = parent_society AND id = parent_id FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Journal does not exist' USING ERRCODE = '23503'; END IF;
        IF parent_posted_at IS NOT NULL THEN
            RAISE EXCEPTION 'Posted journal lines are immutable' USING ERRCODE = '23514';
        END IF;
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
    END;
    $line$;

    CREATE TRIGGER guard_journal_entry BEFORE INSERT OR UPDATE OR DELETE ON vidyanidhi.journal_entries
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.guard_journal_entry();
    CREATE TRIGGER guard_journal_line BEFORE INSERT OR UPDATE OR DELETE ON vidyanidhi.journal_lines
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.guard_journal_line();

    REVOKE ALL ON FUNCTION vidyanidhi.guard_journal_entry() FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.guard_journal_line() FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations (version) VALUES (5);
END;
$migration$;

COMMIT;
