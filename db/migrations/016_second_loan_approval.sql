BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 16) THEN RETURN; END IF;
    CREATE FUNCTION vidyanidhi.requires_second_loan_approval(amount numeric) RETURNS boolean
        LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $limit$ SELECT amount >= 60000 $limit$;

    ALTER TABLE vidyanidhi.loan_applications ADD UNIQUE (society_id,id);
    CREATE TABLE vidyanidhi.loan_second_approvals (
        society_id bigint NOT NULL,
        application_id bigint NOT NULL,
        approved_by bigint NOT NULL,
        approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(society_id,application_id),
        FOREIGN KEY(society_id,application_id) REFERENCES vidyanidhi.loan_applications(society_id,id),
        FOREIGN KEY(society_id,approved_by) REFERENCES vidyanidhi.staff_accounts(society_id,id)
    );
    ALTER TABLE vidyanidhi.audit_events DROP CONSTRAINT audit_events_event_type_check;
    ALTER TABLE vidyanidhi.audit_events ADD CHECK(event_type IN (
        'collection_recorded','savings_posted','loan_submitted','loan_approved','loan_rejected','cash_closed','loan_second_approved'
    ));
    CREATE FUNCTION vidyanidhi.approve_loan_second(p_society bigint,p_admin bigint,p_application bigint)
        RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $approve$
    BEGIN
        PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_admin
            AND role='admin' AND enabled AND NOT password_change_required FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Second approval not permitted' USING ERRCODE='42501'; END IF;
        PERFORM 1 FROM vidyanidhi.loan_applications WHERE society_id=p_society AND id=p_application
            AND decision='approved' AND vidyanidhi.requires_second_loan_approval(requested_bdt)
            AND submitted_by<>p_admin AND decided_by<>p_admin FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Independent administrator and manager-approved qualifying loan required' USING ERRCODE='22023'; END IF;
        INSERT INTO vidyanidhi.loan_second_approvals(society_id,application_id,approved_by)
            VALUES (p_society,p_application,p_admin) ON CONFLICT DO NOTHING;
        IF FOUND THEN
            INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
                VALUES(p_society,p_admin,'loan_second_approved',p_application::text);
        END IF;
        RETURN p_application;
    END;
    $approve$;

    CREATE FUNCTION vidyanidhi.enforce_second_loan_approval() RETURNS trigger
        LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $enforce$
    BEGIN
        IF vidyanidhi.requires_second_loan_approval(NEW.principal_bdt) AND NOT EXISTS (
            SELECT 1 FROM vidyanidhi.loan_second_approvals a WHERE (a.society_id,a.application_id)=(NEW.society_id,NEW.application_id)
        ) THEN RAISE EXCEPTION 'Administrator second approval required' USING ERRCODE='55000'; END IF;
        RETURN NEW;
    END;
    $enforce$;
    DROP TRIGGER loan_disbursement_requires_policy ON vidyanidhi.disbursed_loans;
    DROP TRIGGER loan_receipt_requires_policy ON vidyanidhi.loan_receipt_postings;
    CREATE TRIGGER enforce_second_loan_approval BEFORE INSERT ON vidyanidhi.disbursed_loans
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.enforce_second_loan_approval();
    REVOKE ALL ON TABLE vidyanidhi.loan_second_approvals FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.approve_loan_second(bigint,bigint,bigint),
        vidyanidhi.requires_second_loan_approval(numeric),vidyanidhi.enforce_second_loan_approval() FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (16);
END;
$migration$;
COMMIT;
