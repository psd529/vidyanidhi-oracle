BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=53) THEN RETURN; END IF;

    ALTER TABLE vidyanidhi.staff_accounts
        ADD COLUMN allow_desktop_collection boolean NOT NULL DEFAULT true,
        ADD COLUMN allow_mobile_collection boolean NOT NULL DEFAULT true,
        ADD COLUMN allow_photo_sync boolean NOT NULL DEFAULT true;

    ALTER TABLE vidyanidhi.societies
        ADD COLUMN shared_pc_mode boolean NOT NULL DEFAULT true,
        ADD COLUMN mobile_photo_sync boolean NOT NULL DEFAULT true,
        ADD COLUMN loan_application_limit numeric(14,2) CHECK (loan_application_limit>0 AND loan_application_limit<1000000000000);

    CREATE TABLE vidyanidhi.staff_login_history (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        society_id bigint NOT NULL,
        staff_id bigint NOT NULL,
        signed_in_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        source text NOT NULL CHECK (source IN ('desktop','mobile')),
        FOREIGN KEY (society_id,staff_id) REFERENCES vidyanidhi.staff_accounts(society_id,id)
    );
    CREATE INDEX staff_login_history_recent ON vidyanidhi.staff_login_history(society_id,staff_id,signed_in_at DESC,id DESC);

    CREATE FUNCTION vidyanidhi.check_collection_channel() RETURNS trigger
    LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $channel$
    BEGIN
        PERFORM 1 FROM vidyanidhi.member_assignments a
        JOIN vidyanidhi.staff_accounts s ON (s.society_id,s.id)=(a.society_id,a.officer_id)
        WHERE (a.society_id,a.id)=(NEW.society_id,NEW.assignment_id)
          AND s.enabled AND NOT s.password_change_required
          AND CASE WHEN NEW.entry_source='mobile' THEN s.allow_mobile_collection ELSE s.allow_desktop_collection END
        FOR SHARE OF s;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Collection channel is not allowed' USING ERRCODE='42501';
        END IF;
        RETURN NEW;
    END;
    $channel$;
    CREATE TRIGGER collection_channel_permission BEFORE INSERT ON vidyanidhi.member_collections
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.check_collection_channel();

    CREATE FUNCTION vidyanidhi.check_loan_application_limit() RETURNS trigger
    LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $limit$
    DECLARE maximum numeric;
    BEGIN
        IF NEW.legacy_reference IS NOT NULL THEN RETURN NEW; END IF;
        SELECT loan_application_limit INTO maximum
        FROM vidyanidhi.societies WHERE id=NEW.society_id FOR SHARE;
        IF maximum IS NOT NULL AND NEW.requested_bdt>maximum THEN
            RAISE EXCEPTION 'Requested amount exceeds society loan limit' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END;
    $limit$;
    CREATE TRIGGER loan_application_amount_limit BEFORE INSERT ON vidyanidhi.loan_applications
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.check_loan_application_limit();

    REVOKE ALL ON TABLE vidyanidhi.staff_login_history FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.check_collection_channel() FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.check_loan_application_limit() FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (53);
END;
$migration$;
COMMIT;
