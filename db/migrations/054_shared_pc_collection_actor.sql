BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 54) THEN
        RETURN;
    END IF;

    ALTER TABLE vidyanidhi.member_collections
        ADD COLUMN recorded_by bigint,
        ADD FOREIGN KEY (society_id, recorded_by) REFERENCES vidyanidhi.staff_accounts(society_id, id);

    CREATE OR REPLACE FUNCTION vidyanidhi.record_member_collection(
        p_society_id bigint,
        p_officer_id bigint,
        p_member_id bigint,
        p_request_id uuid,
        p_amount_bdt numeric,
        p_purpose text,
        p_entry_source text,
        p_actor_id bigint
    ) RETURNS bigint
    LANGUAGE plpgsql
    SET search_path = pg_catalog, vidyanidhi
    AS $record$
    DECLARE
        previous_id bigint;
        previous_officer_id bigint;
        previous_member_id bigint;
        previous_amount numeric;
        previous_purpose text;
        active_assignment_id bigint;
        collection_id bigint;
        effective_actor_id bigint;
        actor_role text;
        is_shared_pc boolean;
    BEGIN
        IF p_society_id IS NULL OR p_officer_id IS NULL OR p_member_id IS NULL OR p_request_id IS NULL
            OR p_amount_bdt IS NULL OR p_amount_bdt <= 0 OR p_amount_bdt >= 1000000000000
            OR p_amount_bdt <> round(p_amount_bdt, 2) OR p_purpose IS NULL OR p_purpose NOT IN ('regular','fund')
            OR (p_entry_source IS NOT NULL AND p_entry_source NOT IN ('desktop','mobile')) THEN
            RAISE EXCEPTION 'Invalid collection details' USING ERRCODE = '22023';
        END IF;

        effective_actor_id := coalesce(p_actor_id, p_officer_id);

        SELECT s.role, soc.shared_pc_mode INTO actor_role, is_shared_pc
        FROM vidyanidhi.staff_accounts s
        JOIN vidyanidhi.societies soc ON soc.id = s.society_id
        WHERE s.society_id = p_society_id AND s.id = effective_actor_id
          AND s.enabled AND NOT s.password_change_required
          AND (s.role = 'credit_officer' OR (s.role = 'manager' AND s.can_collect_members) OR (s.role = 'admin' AND soc.shared_pc_mode))
        FOR SHARE OF s;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Collection permission required' USING ERRCODE = '42501';
        END IF;

        IF effective_actor_id <> p_officer_id THEN
            IF NOT (is_shared_pc AND actor_role IN ('manager', 'admin')) THEN
                RAISE EXCEPTION 'Shared PC permission required to collect on behalf of another officer' USING ERRCODE = '42501';
            END IF;
            PERFORM 1 FROM vidyanidhi.staff_accounts
            WHERE society_id = p_society_id AND id = p_officer_id
              AND enabled AND NOT password_change_required
              AND (role = 'credit_officer' OR (role = 'manager' AND can_collect_members))
            FOR SHARE;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Target officer is not eligible for collection' USING ERRCODE = '42501';
            END IF;
        ELSE
            IF actor_role NOT IN ('credit_officer', 'manager') THEN
                RAISE EXCEPTION 'Admin cannot hold direct member collection assignment' USING ERRCODE = '42501';
            END IF;
        END IF;

        PERFORM pg_advisory_xact_lock(hashtextextended('member_collection:' || p_society_id || ':' || p_request_id, 0));

        SELECT c.id, a.officer_id, a.member_id, c.amount_bdt, c.purpose
          INTO previous_id, previous_officer_id, previous_member_id, previous_amount, previous_purpose
          FROM vidyanidhi.member_collections AS c
          JOIN vidyanidhi.member_assignments AS a ON a.society_id = c.society_id AND a.id = c.assignment_id
         WHERE c.society_id = p_society_id AND c.request_id = p_request_id;

        IF FOUND THEN
            IF previous_officer_id <> p_officer_id OR previous_member_id <> p_member_id OR previous_amount <> p_amount_bdt OR previous_purpose <> p_purpose THEN
                RAISE EXCEPTION 'Collection request already used with different details' USING ERRCODE = '22023';
            END IF;
            RETURN previous_id;
        END IF;

        SELECT a.id INTO active_assignment_id
          FROM vidyanidhi.member_assignments AS a
         WHERE a.society_id = p_society_id AND a.officer_id = p_officer_id
           AND a.member_id = p_member_id AND a.released_at IS NULL
           FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Member is not assigned to the collecting officer' USING ERRCODE = '42501';
        END IF;

        INSERT INTO vidyanidhi.member_collections (society_id, assignment_id, request_id, amount_bdt, purpose, entry_source, recorded_by)
        VALUES (p_society_id, active_assignment_id, p_request_id, p_amount_bdt, p_purpose, p_entry_source, effective_actor_id)
        RETURNING id INTO collection_id;
        RETURN collection_id;
    END;
    $record$;

    REVOKE ALL ON FUNCTION vidyanidhi.record_member_collection(bigint,bigint,bigint,uuid,numeric,text,text,bigint) FROM PUBLIC;

    CREATE OR REPLACE FUNCTION vidyanidhi.record_member_collection(
        p_society_id bigint,p_officer_id bigint,p_member_id bigint,p_request_id uuid,p_amount_bdt numeric,p_purpose text,p_entry_source text
    ) RETURNS bigint LANGUAGE sql SET search_path=pg_catalog,vidyanidhi AS $compat$
        SELECT vidyanidhi.record_member_collection(p_society_id,p_officer_id,p_member_id,p_request_id,p_amount_bdt,p_purpose,p_entry_source,NULL);
    $compat$;

    CREATE OR REPLACE FUNCTION vidyanidhi.log_operation() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, vidyanidhi AS $log$
    DECLARE
        actor bigint;
        operation text;
        reference text;
    BEGIN
        CASE TG_TABLE_NAME
            WHEN 'member_collections' THEN
                IF NEW.recorded_by IS NOT NULL THEN
                    actor := NEW.recorded_by;
                ELSE
                    SELECT officer_id INTO STRICT actor FROM vidyanidhi.member_assignments
                    WHERE society_id=NEW.society_id AND id=NEW.assignment_id;
                END IF;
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

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (54);
END;
$migration$;
COMMIT;
