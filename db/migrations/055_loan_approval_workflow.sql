BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 55) THEN RETURN; END IF;

    CREATE OR REPLACE FUNCTION vidyanidhi.review_loan_application(
        p_society bigint, p_actor bigint, p_application bigint, p_decision text, p_note text
    ) RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $review$
    DECLARE
        application vidyanidhi.loan_applications%ROWTYPE;
        cleaned_note text := nullif(btrim(p_note), '');
    BEGIN
        IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected')
           OR char_length(cleaned_note) > 300 OR (p_decision = 'rejected' AND cleaned_note IS NULL) THEN
            RAISE EXCEPTION 'Invalid decision or missing rejection reason' USING ERRCODE='22023';
        END IF;
        PERFORM 1 FROM vidyanidhi.staff_accounts
        WHERE society_id=p_society AND id=p_actor AND enabled AND NOT password_change_required AND role='manager'
        FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Only a manager can review an application' USING ERRCODE='42501'; END IF;

        SELECT * INTO application FROM vidyanidhi.loan_applications
        WHERE society_id=p_society AND id=p_application FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Application was not found' USING ERRCODE='22023'; END IF;
        IF application.submitted_by=p_actor THEN
            RAISE EXCEPTION 'A manager cannot review their own application' USING ERRCODE='42501';
        END IF;
        IF application.decision IS NOT NULL THEN
            IF application.decided_by=p_actor AND application.decision=p_decision
               AND application.decision_note IS NOT DISTINCT FROM cleaned_note THEN RETURN application.id; END IF;
            RAISE EXCEPTION 'This application has already been reviewed' USING ERRCODE='23505';
        END IF;
        IF p_decision='approved' THEN
            PERFORM 1 FROM vidyanidhi.members
            WHERE society_id=p_society AND id=application.member_id AND status='active' FOR SHARE;
            IF NOT FOUND THEN RAISE EXCEPTION 'An active member is required for approval' USING ERRCODE='55000'; END IF;
        END IF;
        UPDATE vidyanidhi.loan_applications
        SET decision=p_decision, decided_by=p_actor, decided_at=clock_timestamp(), decision_note=cleaned_note
        WHERE society_id=p_society AND id=p_application;
        RETURN p_application;
    END;
    $review$;

    CREATE OR REPLACE FUNCTION vidyanidhi.approve_loan_second(p_society bigint,p_admin bigint,p_application bigint)
    RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $approve$
    DECLARE
        application vidyanidhi.loan_applications%ROWTYPE;
    BEGIN
        PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_admin
            AND role='admin' AND enabled AND NOT password_change_required FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Second approval not permitted' USING ERRCODE='42501'; END IF;
        SELECT * INTO application FROM vidyanidhi.loan_applications WHERE society_id=p_society AND id=p_application
            AND decision='approved' AND legacy_reference IS NULL AND vidyanidhi.requires_second_loan_approval(requested_bdt)
            AND submitted_by<>p_admin AND decided_by<>p_admin FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Independent administrator and qualifying manager-approved application required' USING ERRCODE='22023';
        END IF;
        IF EXISTS (SELECT 1 FROM vidyanidhi.loan_second_approvals WHERE society_id=p_society AND application_id=p_application)
            THEN RETURN p_application; END IF;
        IF EXISTS (SELECT 1 FROM vidyanidhi.disbursed_loans WHERE society_id=p_society AND application_id=p_application)
            THEN RAISE EXCEPTION 'The loan was already disbursed' USING ERRCODE='55000'; END IF;
        PERFORM 1 FROM vidyanidhi.members
        WHERE society_id=p_society AND id=application.member_id AND status='active' FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'An active member is required for second approval' USING ERRCODE='55000'; END IF;

        INSERT INTO vidyanidhi.loan_second_approvals(society_id,application_id,approved_by)
        VALUES (p_society,p_application,p_admin);
        INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
        VALUES (p_society,p_admin,'loan_second_approved',p_application::text);
        RETURN p_application;
    END;
    $approve$;

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (55);
END;
$migration$;
COMMIT;
