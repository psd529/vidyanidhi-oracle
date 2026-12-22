BEGIN;
SELECT pg_advisory_xact_lock(60190401);
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM vidyanidhi.schema_migrations WHERE version=80) THEN RETURN; END IF;
  -- 075 left expense.entry out of the manager defaults. Expenses are maker-checker:
  -- the maker cannot approve their own voucher, so an admin's expense needs a
  -- manager who can open the expense page. Restore the earlier behaviour for
  -- managers; the admin can still switch it off per person.
  INSERT INTO vidyanidhi.role_permission_defaults(role,key) VALUES ('manager','expense.entry')
    ON CONFLICT DO NOTHING;
  INSERT INTO vidyanidhi.staff_permissions(society_id,staff_id,key,granted_by)
  SELECT s.society_id,s.id,'expense.entry',
         (SELECT a.id FROM vidyanidhi.staff_accounts a WHERE a.society_id=s.society_id AND a.role='admin' ORDER BY a.id LIMIT 1)
    FROM vidyanidhi.staff_accounts s
   WHERE s.enabled AND s.role='manager'
  ON CONFLICT DO NOTHING;
  UPDATE vidyanidhi.staff_accounts SET permission_version=permission_version+1
   WHERE enabled AND role='manager';
  INSERT INTO vidyanidhi.schema_migrations(version) VALUES (80);
END;
$migration$;
COMMIT;
