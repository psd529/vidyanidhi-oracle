BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 7) THEN RETURN; END IF;

    CREATE TABLE vidyanidhi.loan_applications (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        society_id bigint NOT NULL,
        member_id bigint NOT NULL,
        submitted_by bigint NOT NULL,
        request_id uuid NOT NULL,
        requested_bdt numeric NOT NULL CHECK (requested_bdt > 0 AND requested_bdt < 1000000000000
            AND requested_bdt = round(requested_bdt, 2)),
        purpose text NOT NULL CHECK (char_length(btrim(purpose)) BETWEEN 1 AND 300),
        submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        decision text CHECK (decision IN ('approved', 'rejected')),
        decided_by bigint,
        decided_at timestamptz,
        decision_note text CHECK (char_length(decision_note) <= 300),
        CHECK (
            (decision IS NULL AND decided_by IS NULL AND decided_at IS NULL AND decision_note IS NULL)
            OR (decision IS NOT NULL AND decided_by IS NOT NULL AND decided_by <> submitted_by
                AND decided_at IS NOT NULL AND decided_at >= submitted_at
                AND (decision <> 'rejected' OR nullif(btrim(decision_note), '') IS NOT NULL))
        ),
        UNIQUE (society_id, request_id),
        FOREIGN KEY (society_id, member_id) REFERENCES vidyanidhi.members(society_id, id),
        FOREIGN KEY (society_id, submitted_by) REFERENCES vidyanidhi.staff_accounts(society_id, id),
        FOREIGN KEY (society_id, decided_by) REFERENCES vidyanidhi.staff_accounts(society_id, id)
    );
    CREATE INDEX loan_applications_member ON vidyanidhi.loan_applications(society_id, member_id, id DESC);
    CREATE INDEX loan_applications_pending ON vidyanidhi.loan_applications(society_id, id DESC) WHERE decision IS NULL;

    CREATE FUNCTION vidyanidhi.submit_loan_application(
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
          AND role IN ('admin', 'credit_officer') FOR SHARE;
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

        IF actor_role = 'credit_officer' THEN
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

    CREATE FUNCTION vidyanidhi.review_loan_application(
        p_society bigint, p_actor bigint, p_application bigint, p_decision text, p_note text
    ) RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $review$
    DECLARE
        current_application vidyanidhi.loan_applications%ROWTYPE;
        cleaned_note text := nullif(btrim(p_note), '');
    BEGIN
        IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected')
           OR char_length(cleaned_note) > 300 OR (p_decision = 'rejected' AND cleaned_note IS NULL) THEN
            RAISE EXCEPTION 'Invalid decision or missing rejection reason' USING ERRCODE = '22023';
        END IF;
        PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id = p_society AND id = p_actor
          AND enabled AND NOT password_change_required AND role = 'manager' FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Only a manager can review a loan application' USING ERRCODE = '42501'; END IF;

        SELECT * INTO current_application FROM vidyanidhi.loan_applications
        WHERE society_id = p_society AND id = p_application FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Application was not found' USING ERRCODE = '22023'; END IF;
        IF current_application.submitted_by = p_actor THEN
            RAISE EXCEPTION 'A manager cannot review their own application submission' USING ERRCODE = '42501';
        END IF;
        IF current_application.decision IS NOT NULL THEN
            IF current_application.decided_by = p_actor AND current_application.decision = p_decision
               AND current_application.decision_note IS NOT DISTINCT FROM cleaned_note THEN
                RETURN current_application.id;
            END IF;
            RAISE EXCEPTION 'This application has already been reviewed' USING ERRCODE = '23505';
        END IF;

        UPDATE vidyanidhi.loan_applications SET
            decision = p_decision, decided_by = p_actor, decided_at = clock_timestamp(), decision_note = cleaned_note
        WHERE society_id = p_society AND id = p_application;
        RETURN p_application;
    END;
    $review$;

    REVOKE ALL ON FUNCTION vidyanidhi.submit_loan_application(bigint,bigint,bigint,uuid,numeric,text) FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.review_loan_application(bigint,bigint,bigint,text,text) FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (7);
END;
$migration$;
COMMIT;
