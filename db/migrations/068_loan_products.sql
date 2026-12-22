BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 68) THEN
        RETURN;
    END IF;

    -- Loan terms are configuration, not constants scattered through the
    -- code. Only the daily product is owner-confirmed (112 installments,
    -- flat 12% profit, 1.75% insurance). Weekly/monthly rules are not
    -- decided yet ("নিয়ম ঠিক হয়নি"), so those rows exist disabled with
    -- no numbers invented for them.
    CREATE TABLE vidyanidhi.loan_products (
        society_id bigint NOT NULL REFERENCES vidyanidhi.societies(id),
        frequency text NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
        installment_count integer CHECK (installment_count BETWEEN 1 AND 400),
        profit_rate numeric(6,4) CHECK (profit_rate >= 0 AND profit_rate < 1),
        insurance_rate numeric(6,4) CHECK (insurance_rate >= 0 AND insurance_rate < 1),
        enabled boolean NOT NULL DEFAULT false,
        approved_by bigint,
        approved_at timestamptz,
        PRIMARY KEY (society_id, frequency),
        CHECK (NOT enabled OR (installment_count IS NOT NULL AND profit_rate IS NOT NULL
               AND insurance_rate IS NOT NULL AND approved_by IS NOT NULL))
    );
    INSERT INTO vidyanidhi.loan_products
        (society_id, frequency, installment_count, profit_rate, insurance_rate,
         enabled, approved_by, approved_at)
    SELECT s.id, 'daily', 112, 0.12, 0.0175,
           admin.id IS NOT NULL, admin.id,
           CASE WHEN admin.id IS NULL THEN NULL ELSE clock_timestamp() END
    FROM vidyanidhi.societies s
    LEFT JOIN LATERAL (
        SELECT a.id FROM vidyanidhi.staff_accounts a
        WHERE a.society_id = s.id AND a.role = 'admin' ORDER BY a.id LIMIT 1
    ) admin ON true;
    INSERT INTO vidyanidhi.loan_products (society_id, frequency)
    SELECT s.id, f FROM vidyanidhi.societies s,
        unnest(ARRAY['weekly','monthly']) AS f;
    REVOKE ALL ON TABLE vidyanidhi.loan_products FROM PUBLIC;

    -- Societies created after this migration get the same products.
    CREATE FUNCTION vidyanidhi.seed_loan_products() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $seed$
    BEGIN
        INSERT INTO vidyanidhi.loan_products
            (society_id, frequency, installment_count, profit_rate, insurance_rate, enabled)
        VALUES (NEW.id, 'daily', 112, 0.12, 0.0175, false),
               (NEW.id, 'weekly', NULL, NULL, NULL, false),
               (NEW.id, 'monthly', NULL, NULL, NULL, false)
        ON CONFLICT DO NOTHING;
        RETURN NEW;
    END;
    $seed$;
    CREATE TRIGGER societies_seed_loan_products AFTER INSERT ON vidyanidhi.societies
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.seed_loan_products();
    REVOKE ALL ON FUNCTION vidyanidhi.seed_loan_products() FROM PUBLIC;
    -- The first admin approves the owner-confirmed daily product.
    CREATE FUNCTION vidyanidhi.approve_daily_loan_product() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $approve$
    BEGIN
        IF NEW.role = 'admin' THEN
            UPDATE vidyanidhi.loan_products
            SET enabled = true, approved_by = NEW.id, approved_at = clock_timestamp()
            WHERE society_id = NEW.society_id AND frequency = 'daily' AND NOT enabled;
        END IF;
        RETURN NEW;
    END;
    $approve$;
    CREATE TRIGGER staff_approve_daily_loan_product AFTER INSERT ON vidyanidhi.staff_accounts
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.approve_daily_loan_product();
    REVOKE ALL ON FUNCTION vidyanidhi.approve_daily_loan_product() FROM PUBLIC;

    ALTER TABLE vidyanidhi.loan_applications
        ADD COLUMN frequency text NOT NULL DEFAULT 'daily'
            CHECK (frequency IN ('daily','weekly','monthly'));
    ALTER TABLE vidyanidhi.disbursed_loans
        ADD COLUMN frequency text NOT NULL DEFAULT 'daily'
            CHECK (frequency IN ('daily','weekly','monthly')),
        ADD COLUMN installment_count integer NOT NULL DEFAULT 112
            CHECK (installment_count BETWEEN 1 AND 400),
        ADD COLUMN cycle_no integer CHECK (cycle_no IS NULL OR cycle_no >= 1);
    -- Freeze which loan cycle each existing disbursement was.
    UPDATE vidyanidhi.disbursed_loans d SET cycle_no = x.n FROM (
        SELECT society_id, application_id,
               row_number() OVER (PARTITION BY society_id, member_id
                                  ORDER BY disbursed_on, application_id) AS n
        FROM vidyanidhi.disbursed_loans
    ) x
    WHERE (d.society_id, d.application_id) = (x.society_id, x.application_id);

    -- The installment ceiling follows the loan's own product, not 112.
    ALTER TABLE vidyanidhi.loan_installments
        DROP CONSTRAINT loan_installments_installment_no_check;
    ALTER TABLE vidyanidhi.loan_installments
        ADD CHECK (installment_no BETWEEN 1 AND 400);

    -- Frequency-aware submission. A disabled product (weekly/monthly
    -- until the owner fixes their rules) cannot be applied for.
    CREATE FUNCTION vidyanidhi.submit_loan_application(
        p_society bigint, p_actor bigint, p_member bigint, p_request uuid,
        p_amount numeric, p_purpose text, p_frequency text
    ) RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $submit$
    DECLARE
        actor_role text;
        cleaned_purpose text := btrim(p_purpose);
        previous vidyanidhi.loan_applications%ROWTYPE;
        application_id bigint;
    BEGIN
        IF p_request IS NULL OR p_amount IS NULL OR p_amount <= 0 OR p_amount >= 1000000000000
            OR p_amount <> round(p_amount, 2) OR cleaned_purpose IS NULL
            OR char_length(cleaned_purpose) NOT BETWEEN 1 AND 300
            OR p_frequency IS NULL OR p_frequency NOT IN ('daily','weekly','monthly') THEN
            RAISE EXCEPTION 'Invalid loan application' USING ERRCODE = '22023';
        END IF;
        SELECT role INTO actor_role FROM vidyanidhi.staff_accounts
        WHERE society_id = p_society AND id = p_actor AND enabled AND NOT password_change_required
          AND role IN ('admin', 'manager', 'credit_officer') FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Loan submission is not permitted' USING ERRCODE = '42501'; END IF;

        PERFORM pg_advisory_xact_lock(hashtextextended('loan_application:' || p_society || ':' || p_request, 0));
        SELECT * INTO previous FROM vidyanidhi.loan_applications WHERE society_id = p_society AND request_id = p_request;
        IF FOUND THEN
            IF previous.submitted_by IS DISTINCT FROM p_actor OR previous.member_id IS DISTINCT FROM p_member
               OR previous.requested_bdt <> p_amount OR previous.purpose <> cleaned_purpose
               OR previous.frequency <> p_frequency THEN
                RAISE EXCEPTION 'Loan request is already used' USING ERRCODE = '23505';
            END IF;
            RETURN previous.id;
        END IF;

        PERFORM 1 FROM vidyanidhi.loan_products
        WHERE society_id = p_society AND frequency = p_frequency AND enabled FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Loan product rules are not decided' USING ERRCODE = '22023';
        END IF;
        IF actor_role IN ('manager', 'credit_officer') THEN
            PERFORM 1 FROM vidyanidhi.member_assignments WHERE society_id = p_society AND member_id = p_member
              AND officer_id = p_actor AND released_at IS NULL FOR SHARE;
            IF NOT FOUND THEN RAISE EXCEPTION 'Member is not assigned to this officer' USING ERRCODE = '42501'; END IF;
        END IF;
        PERFORM 1 FROM vidyanidhi.members WHERE society_id = p_society AND id = p_member;
        IF NOT FOUND THEN RAISE EXCEPTION 'Member was not found' USING ERRCODE = '22023'; END IF;
        INSERT INTO vidyanidhi.loan_applications
            (society_id, member_id, submitted_by, request_id, requested_bdt, purpose, frequency)
        VALUES (p_society, p_member, p_actor, p_request, p_amount, cleaned_purpose, p_frequency)
        RETURNING id INTO application_id;
        RETURN application_id;
    END;
    $submit$;
    REVOKE ALL ON FUNCTION vidyanidhi.submit_loan_application(bigint,bigint,bigint,uuid,numeric,text,text) FROM PUBLIC;

    -- The old frequency-blind overload must not bypass product rules.
    DROP FUNCTION vidyanidhi.submit_loan_application(bigint,bigint,bigint,uuid,numeric,text);
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (68);
END;
$migration$;
COMMIT;
