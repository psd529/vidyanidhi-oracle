BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=75) THEN RETURN; END IF;

  -- ২. অনুমতি -------------------------------------------------------
  CREATE TABLE vidyanidhi.permission_catalog (
    key text PRIMARY KEY CHECK (key ~ '^[a-z]+\.[a-z]+$'),
    label text NOT NULL
  );
  INSERT INTO vidyanidhi.permission_catalog(key,label) VALUES
    ('collection.entry','আদায় এন্ট্রি'),('member.create','নতুন সদস্য'),('loan.apply','ঋণ আবেদন'),
    ('loan.approve','ঋণ অনুমোদন'),('loan.disburse','ঋণ বিতরণ ও বীমা'),('cashbook.view','ক্যাশবুক দেখা'),
    ('expense.entry','খরচ এন্ট্রি'),('payable.post','মাসিক দায় পোস্ট'),('day.close','দিন বন্ধ'),
    ('collection.mobile','মোবাইলে আদায়'),('audit.view','অডিট লগ দেখা'),
    ('report.view','বকেয়া ও ডিপিএস/এফডিআর রিপোর্ট');   -- সংস্করণ ৩ (২.৮)

  CREATE TABLE vidyanidhi.role_permission_defaults (
    role text NOT NULL CHECK (role IN ('manager','credit_officer')),
    key text NOT NULL REFERENCES vidyanidhi.permission_catalog(key),
    PRIMARY KEY (role,key)
  );
  INSERT INTO vidyanidhi.role_permission_defaults(role,key)
  SELECT 'manager',k FROM unnest(ARRAY['collection.entry','member.create','loan.apply','loan.approve','loan.disburse',
         'cashbook.view','payable.post','day.close','collection.mobile','audit.view','report.view']) k
  UNION ALL
  SELECT 'credit_officer',k FROM unnest(ARRAY['collection.entry','member.create','loan.apply','collection.mobile']) k;

  CREATE TABLE vidyanidhi.staff_permissions (
    society_id bigint NOT NULL,
    staff_id bigint NOT NULL,
    key text NOT NULL REFERENCES vidyanidhi.permission_catalog(key),
    granted_by bigint,
    granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (society_id,staff_id,key),
    FOREIGN KEY (society_id,staff_id) REFERENCES vidyanidhi.staff_accounts(society_id,id) ON DELETE CASCADE,
    FOREIGN KEY (society_id,granted_by) REFERENCES vidyanidhi.staff_accounts(society_id,id)
  );
  ALTER TABLE vidyanidhi.staff_accounts ADD COLUMN permission_version integer NOT NULL DEFAULT 1;

  -- এখনকার আচরণ বজায় রাখতে: চালু অফিসারদের পদের শুরুর তালিকা কপি
  INSERT INTO vidyanidhi.staff_permissions(society_id,staff_id,key,granted_by)
  SELECT s.society_id,s.id,d.key,
         (SELECT a.id FROM vidyanidhi.staff_accounts a WHERE a.society_id=s.society_id AND a.role='admin' ORDER BY a.id LIMIT 1)
    FROM vidyanidhi.staff_accounts s JOIN vidyanidhi.role_permission_defaults d ON d.role=s.role
   WHERE s.enabled AND s.role IN ('manager','credit_officer');

  CREATE FUNCTION vidyanidhi.require_admin(p_society bigint, p_actor bigint) RETURNS void
  LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $a$
  BEGIN
    PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_actor AND role='admin' AND enabled AND NOT password_change_required FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Admin only' USING ERRCODE='42501'; END IF;
  END; $a$;

  CREATE FUNCTION vidyanidhi.has_permission(p_society bigint, p_actor bigint, p_key text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path=pg_catalog,vidyanidhi AS $h$
    SELECT EXISTS (SELECT 1 FROM vidyanidhi.staff_accounts s WHERE s.society_id=p_society AND s.id=p_actor AND s.enabled
      AND (s.role='admin' OR EXISTS (SELECT 1 FROM vidyanidhi.staff_permissions p
            WHERE p.society_id=p_society AND p.staff_id=p_actor AND p.key=p_key)));
  $h$;

  CREATE FUNCTION vidyanidhi.set_staff_permission(p_society bigint, p_actor bigint, p_staff bigint, p_key text, p_on boolean)
  RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $s$
  DECLARE was boolean;
  BEGIN
    PERFORM vidyanidhi.require_admin(p_society,p_actor);       -- ম্যানেজার এখানে কখনো ঢুকতে পারেন না
    PERFORM 1 FROM vidyanidhi.staff_accounts WHERE society_id=p_society AND id=p_staff
      AND role IN ('manager','credit_officer') AND enabled FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Not a manager or credit officer' USING ERRCODE='22023'; END IF;
    IF p_on IS NULL OR NOT EXISTS(SELECT FROM vidyanidhi.permission_catalog WHERE key=p_key) THEN
      RAISE EXCEPTION 'Invalid permission' USING ERRCODE='22023';
    END IF;
    was := EXISTS (SELECT 1 FROM vidyanidhi.staff_permissions WHERE society_id=p_society AND staff_id=p_staff AND key=p_key);
    IF was = p_on THEN RETURN; END IF;
    IF p_on THEN
      INSERT INTO vidyanidhi.staff_permissions(society_id,staff_id,key,granted_by) VALUES (p_society,p_staff,p_key,p_actor);
    ELSE
      DELETE FROM vidyanidhi.staff_permissions WHERE society_id=p_society AND staff_id=p_staff AND key=p_key;
    END IF;
    UPDATE vidyanidhi.staff_accounts SET permission_version=permission_version+1 WHERE society_id=p_society AND id=p_staff;
    INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
      VALUES (p_society,p_actor,'permission_changed',
        jsonb_build_object('staff',p_staff,'key',p_key,'old',was,'new',p_on)::text);
  END; $s$;
  REVOKE ALL ON FUNCTION vidyanidhi.set_staff_permission(bigint,bigint,bigint,text,boolean) FROM PUBLIC;
  CREATE FUNCTION vidyanidhi.seed_staff_permissions() RETURNS trigger LANGUAGE plpgsql
    SET search_path=pg_catalog,vidyanidhi AS $seed$
  BEGIN
    IF TG_OP='UPDATE' THEN
      IF OLD.enabled=NEW.enabled AND OLD.role=NEW.role THEN RETURN NEW; END IF;
      DELETE FROM vidyanidhi.staff_permissions WHERE society_id=NEW.society_id AND staff_id=NEW.id;
    END IF;
    IF NEW.enabled THEN
      INSERT INTO vidyanidhi.staff_permissions(society_id,staff_id,key)
        SELECT NEW.society_id,NEW.id,d.key FROM vidyanidhi.role_permission_defaults d WHERE d.role=NEW.role;
    END IF;
    RETURN NEW;
  END; $seed$;
  CREATE TRIGGER seed_staff_permissions AFTER INSERT OR UPDATE OF enabled,role ON vidyanidhi.staff_accounts
    FOR EACH ROW EXECUTE FUNCTION vidyanidhi.seed_staff_permissions();
  -- Prevent legacy deletion routines from accepting delegated manager flags.
  UPDATE vidyanidhi.staff_accounts SET can_edit_members=false,can_delete_members=false
    WHERE can_edit_members OR can_delete_members;
  ALTER TABLE vidyanidhi.staff_accounts ADD CONSTRAINT member_changes_admin_only
    CHECK (NOT can_edit_members AND NOT can_delete_members);

  CREATE FUNCTION vidyanidhi.apply_permission_form(
    org bigint, actor bigint, staff bigint, expected_role text, expected_version integer,
    token text, credential text, requested jsonb, desktop boolean, photo boolean, assignment boolean)
  RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,vidyanidhi AS $batch$
  DECLARE prior vidyanidhi.staff_accounts%ROWTYPE; perm text;
  BEGIN
    PERFORM vidyanidhi.require_admin(org,actor);
    IF NOT EXISTS(SELECT FROM vidyanidhi.staff_accounts a JOIN vidyanidhi.staff_sessions ss ON ss.staff_id=a.id
      WHERE a.society_id=org AND a.id=actor AND a.pin_hash=credential AND a.pin_locked_until IS NULL
      AND ss.token_hash=token AND NOT ss.temporary AND ss.expires_at>now()) THEN RETURN false; END IF;
    SELECT * INTO prior FROM vidyanidhi.staff_accounts WHERE society_id=org AND id=staff AND enabled
      AND role IN ('manager','credit_officer') AND role=expected_role AND permission_version=expected_version FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    FOR perm IN SELECT key FROM vidyanidhi.permission_catalog ORDER BY key LOOP
      PERFORM vidyanidhi.set_staff_permission(org,actor,staff,perm,requested ? perm);
    END LOOP;
    UPDATE vidyanidhi.staff_accounts SET permission_version=permission_version+1,
      allow_desktop_collection=desktop,allow_mobile_collection=requested ? 'collection.mobile',
      allow_photo_sync=photo,can_manage_assignments=role='manager' AND assignment,
      can_collect_members=role='manager' AND requested ? 'collection.entry',
      can_register_members=role='manager' AND requested ? 'member.create'
      WHERE id=staff AND society_id=org;
    INSERT INTO vidyanidhi.audit_events(society_id,actor_id,event_type,target)
      VALUES(org,actor,'permission_changed',json_build_object('staff',staff,
        'old',json_build_array(prior.allow_desktop_collection,prior.allow_photo_sync,prior.can_manage_assignments),
        'new',json_build_array(desktop,photo,assignment))::text);
    RETURN true;
  END; $batch$;
  REVOKE ALL ON FUNCTION vidyanidhi.apply_permission_form(bigint,bigint,bigint,text,integer,text,text,jsonb,boolean,boolean,boolean) FROM PUBLIC;
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES(75);
END;
$migration$;
COMMIT;
