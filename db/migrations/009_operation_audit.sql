BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 9) THEN RETURN; END IF;

    CREATE TABLE vidyanidhi.audit_events (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        society_id bigint NOT NULL,
        actor_id bigint NOT NULL,
        event_type text NOT NULL CHECK (event_type IN (
            'collection_recorded','savings_posted','loan_submitted','loan_approved','loan_rejected','cash_closed'
        )),
        target text NOT NULL,
        event_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        FOREIGN KEY (society_id, actor_id) REFERENCES vidyanidhi.staff_accounts(society_id,id)
    );
    CREATE INDEX audit_events_recent ON vidyanidhi.audit_events(society_id,id DESC);

    CREATE FUNCTION vidyanidhi.audit_append_only() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $immutable$
    BEGIN
        RAISE EXCEPTION 'Audit events are append only' USING ERRCODE = '23514';
    END;
    $immutable$;
    CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON vidyanidhi.audit_events
        FOR EACH STATEMENT EXECUTE FUNCTION vidyanidhi.audit_append_only();

    CREATE FUNCTION vidyanidhi.log_operation() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $log$
    DECLARE
        actor bigint;
        operation text;
        reference text;
    BEGIN
        CASE TG_TABLE_NAME
            WHEN 'member_collections' THEN
                SELECT officer_id INTO STRICT actor FROM vidyanidhi.member_assignments
                WHERE society_id=NEW.society_id AND id=NEW.assignment_id;
                operation := 'collection_recorded';
                reference := NEW.id::text;
            WHEN 'savings_receipt_postings' THEN
                SELECT created_by INTO STRICT actor FROM vidyanidhi.journal_entries
                WHERE society_id=NEW.society_id AND id=NEW.journal_id;
                operation := 'savings_posted';
                reference := NEW.journal_id::text;
            WHEN 'loan_applications' THEN
                IF TG_OP = 'INSERT' THEN
                    actor := NEW.submitted_by;
                    operation := 'loan_submitted';
                ELSE
                    actor := NEW.decided_by;
                    operation := 'loan_' || NEW.decision;
                END IF;
                reference := NEW.id::text;
            WHEN 'cash_closings' THEN
                actor := NEW.closed_by;
                operation := 'cash_closed';
                reference := to_char(NEW.business_day,'YYYY-MM-DD');
            ELSE
                RAISE EXCEPTION 'Unsupported audit event source';
        END CASE;
        INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
        VALUES (NEW.society_id,actor,operation,reference);
        RETURN NEW;
    END;
    $log$;

    CREATE TRIGGER audit_collection AFTER INSERT ON vidyanidhi.member_collections
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.log_operation();
    CREATE TRIGGER audit_savings_posting AFTER INSERT ON vidyanidhi.savings_receipt_postings
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.log_operation();
    CREATE TRIGGER audit_loan_submission AFTER INSERT ON vidyanidhi.loan_applications
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.log_operation();
    CREATE TRIGGER audit_loan_decision AFTER UPDATE ON vidyanidhi.loan_applications
        FOR EACH ROW WHEN (OLD.decision IS NULL AND NEW.decision IS NOT NULL)
        EXECUTE FUNCTION vidyanidhi.log_operation();
    CREATE TRIGGER audit_cash_closing AFTER INSERT ON vidyanidhi.cash_closings
        FOR EACH ROW EXECUTE FUNCTION vidyanidhi.log_operation();

    REVOKE ALL ON TABLE vidyanidhi.audit_events FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.audit_append_only() FROM PUBLIC;
    REVOKE ALL ON FUNCTION vidyanidhi.log_operation() FROM PUBLIC;
    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (9);
END;
$migration$;
COMMIT;
