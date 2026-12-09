BEGIN;
SELECT pg_advisory_xact_lock(60190401);

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version = 51) THEN
        RETURN;
    END IF;

    ALTER TABLE vidyanidhi.member_collections ADD COLUMN entry_source text
        CHECK (entry_source IN ('desktop','mobile'));

    CREATE OR REPLACE FUNCTION vidyanidhi.record_member_collection(
        p_society_id bigint,
        p_officer_id bigint,
        p_member_id bigint,
        p_request_id uuid,
        p_amount_bdt numeric,
        p_purpose text,
        p_entry_source text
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
    BEGIN
        IF p_society_id IS NULL OR p_officer_id IS NULL OR p_member_id IS NULL OR p_request_id IS NULL
            OR p_amount_bdt IS NULL OR p_amount_bdt <= 0 OR p_amount_bdt >= 1000000000000
            OR p_amount_bdt <> round(p_amount_bdt, 2) OR p_purpose IS NULL OR p_purpose NOT IN ('regular','fund')
            OR (p_entry_source IS NOT NULL AND p_entry_source NOT IN ('desktop','mobile')) THEN
            RAISE EXCEPTION 'Invalid collection details' USING ERRCODE = '22023';
        END IF;

        PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society_id AND id=p_officer_id
          AND enabled AND NOT password_change_required AND (role='credit_officer' OR (role='manager' AND can_collect_members)) FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Collection permission required' USING ERRCODE='42501'; END IF;

        -- Serialize retries for the same society and request, even across connections.
        PERFORM pg_advisory_xact_lock(hashtextextended('member_collection:' || p_society_id || ':' || p_request_id, 0));

        SELECT c.id, a.officer_id, a.member_id, c.amount_bdt,c.purpose
          INTO previous_id, previous_officer_id, previous_member_id, previous_amount,previous_purpose
          FROM vidyanidhi.member_collections AS c
          JOIN vidyanidhi.member_assignments AS a ON a.society_id = c.society_id AND a.id = c.assignment_id
         WHERE c.society_id = p_society_id AND c.request_id = p_request_id;

        IF FOUND THEN
            IF previous_officer_id <> p_officer_id OR previous_member_id <> p_member_id OR previous_amount <> p_amount_bdt OR previous_purpose<>p_purpose THEN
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

        INSERT INTO vidyanidhi.member_collections (society_id, assignment_id, request_id, amount_bdt,purpose,entry_source)
        VALUES (p_society_id, active_assignment_id, p_request_id, p_amount_bdt,p_purpose,p_entry_source)
        RETURNING id INTO collection_id;
        RETURN collection_id;
    END;
    $record$;

    REVOKE ALL ON FUNCTION vidyanidhi.record_member_collection(bigint,bigint,bigint,uuid,numeric,text,text) FROM PUBLIC;
    CREATE OR REPLACE FUNCTION vidyanidhi.record_member_collection(
        p_society_id bigint,p_officer_id bigint,p_member_id bigint,p_request_id uuid,p_amount_bdt numeric,p_purpose text
    ) RETURNS bigint LANGUAGE sql SET search_path=pg_catalog,vidyanidhi AS $compat$
        SELECT vidyanidhi.record_member_collection(p_society_id,p_officer_id,p_member_id,p_request_id,p_amount_bdt,p_purpose,NULL);
    $compat$;

    INSERT INTO vidyanidhi.schema_migrations(version) VALUES (51);
END;
$migration$;
COMMIT;
