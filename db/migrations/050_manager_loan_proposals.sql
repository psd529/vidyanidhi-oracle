BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 50) THEN
        RETURN;
    END IF;

    CREATE OR REPLACE FUNCTION vidyanidhi.submit_loan_application(
        p_society bigint, p_actor bigint, p_member bigint, p_request uuid, p_amount numeric, p_purpose text
    ) RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $submit$
    DECLARE
        actor_role text;
        cleaned_purpose text := btrim(p_purpose);
        previous vidyanidhi.loan_applications%ROWTYPE;
        application_id bigint;
    BEGIN
        IF p_request IS NULL OR p_amount IS NULL OR p_amount <= 0 OR p_amount >= 1000000000000
            OR p_amount <> round(p_amount, 2) OR cleaned_purpose IS NULL
            OR char_length(cleaned_purpose) NOT BETWEEN 1 AND 300 THEN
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
               OR previous.requested_bdt <> p_amount OR previous.purpose <> cleaned_purpose THEN
                RAISE EXCEPTION 'Loan request is already used' USING ERRCODE = '23505';
            END IF;
            RETURN previous.id;
        END IF;

        IF actor_role IN ('manager', 'credit_officer') THEN
            PERFORM 1 FROM vidyanidhi.member_assignments WHERE society_id = p_society AND member_id = p_member
              AND officer_id = p_actor AND released_at IS NULL FOR SHARE;
            IF NOT FOUND THEN RAISE EXCEPTION 'Member is not assigned to this officer' USING ERRCODE = '42501'; END IF;
        END IF;
        PERFORM 1 FROM vidyanidhi.members WHERE society_id = p_society AND id = p_member;
        IF NOT FOUND THEN RAISE EXCEPTION 'Member was not found' USING ERRCODE = '22023'; END IF;
        INSERT INTO vidyanidhi.loan_applications(society_id, member_id, submitted_by, request_id, requested_bdt, purpose)
        VALUES (p_society, p_member, p_actor, p_request, p_amount, cleaned_purpose)
        RETURNING id INTO application_id;
        RETURN application_id;
    END;
    $submit$;

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (50);
END;
$migration$;
COMMIT;
