-- Executed before draining any session and again after the embedded migrations.
-- This is a dedicated Console database. There is no CREATE ROLE, ALTER ROLE,
-- membership grant or requirement to see pg_authid or terminate other users.
DO $$
DECLARE
    logins name[] := ARRAY['console_web','console_hold','console_history'];
    principals name[] := array_append(logins, session_user);
BEGIN
    IF current_user <> session_user OR session_user = ANY(logins) OR current_schema() <> 'public'
       OR NOT EXISTS (SELECT FROM pg_database WHERE datname = current_database() AND datdba = session_user::regrole)
       OR NOT EXISTS (SELECT FROM pg_namespace WHERE nspname = 'public'
            AND nspowner IN (session_user::regrole, 'pg_database_owner'::regrole))
       OR (inet_client_addr() IS NOT NULL AND NOT EXISTS (SELECT FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl)) THEN
        RAISE EXCEPTION 'wrong Console database owner or schema';
    END IF;

    IF (SELECT count(*) FROM pg_roles WHERE rolname = ANY(principals)
        AND rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
        AND (rolname = session_user OR NOT rolinherit)
        AND (rolvaliduntil IS NULL OR rolvaliduntil = 'infinity'::timestamptz)) <> 4
       OR EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid IN (m.roleid, m.member)
            WHERE r.rolname = ANY(principals))
       OR EXISTS (SELECT FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
            WHERE r.rolname = ANY(principals) AND s.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname=current_database())))
       OR EXISTS (SELECT FROM pg_roles r WHERE r.rolname = ANY(logins) AND (
            has_database_privilege(r.oid, current_database(), 'CREATE') OR
            has_parameter_privilege(r.oid, 'session_replication_role', 'SET') OR
            EXISTS (SELECT FROM pg_namespace n WHERE has_schema_privilege(r.oid, n.oid, 'CREATE') OR
                (n.nspname NOT IN ('public','information_schema') AND n.nspname !~ '^pg_'
                 AND has_schema_privilege(r.oid, n.oid, 'USAGE'))))) THEN
        RAISE EXCEPTION 'unsafe Console custody roles';
    END IF;

    -- Only the database owner may install objects on the functions' search
    -- path. CNPG bootstraps its own invoker RPC and pg_stat_statements as
    -- postgres, not as the application owner. Never change those objects.
    IF EXISTS (SELECT FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname='public'
            AND a.privilege_type='CREATE' AND a.grantee NOT IN (n.nspowner, session_user::regrole))
       OR EXISTS (SELECT FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND NOT (
            (c.relowner=session_user::regrole AND (c.relkind='i' OR (c.relkind='r' AND c.relpersistence='p'
                AND NOT c.relispartition AND NOT c.relhasrules AND NOT c.relforcerowsecurity
                AND (NOT c.relrowsecurity OR c.relname='console_migrations')
                AND c.relname IN ('console_schema_migrations','console_migrations','groups','people','memberships',
                    'apps','app_owners','redirects','app_access_requests','app_comments','app_screenshots','app_comment_seen',
                    'build_prompt_versions','build_sessions','build_turns','build_spec_revisions','build_turn_attempts',
                    'build_session_effects','build_command_receipts','build_turn_progress','conversation_settings',
                    'retired_app_access_decisions','console_access_holds'))))
            OR (pg_get_userbyid(c.relowner)='postgres' AND EXISTS (SELECT FROM pg_depend d JOIN pg_extension e ON e.oid=d.refobjid
                WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e' AND e.extname='pg_stat_statements'))))
       OR EXISTS (SELECT FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND (
            (p.proowner=session_user::regrole AND p.proname IN ('build_immutable_payload','console_guard_access_writer',
                'console_guard_access_app','console_guard_hold_app','console_guard_hold_source','console_guard_hold_receipt',
                'console_begin_access_hold','console_pin_access_hold','console_revoke_access_hold'))
            OR (pg_get_userbyid(p.proowner)='postgres' AND (
                (p.oid=to_regprocedure('public.appthrust_query(text,integer,integer)') AND NOT p.prosecdef
                    AND NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname=ANY(logins) AND has_function_privilege(r.oid,p.oid,'EXECUTE')))
                OR EXISTS (SELECT FROM pg_depend d JOIN pg_extension e ON e.oid=d.refobjid
                    WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e' AND e.extname='pg_stat_statements')))
            ) IS NOT TRUE)
       OR EXISTS (SELECT FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid WHERE c.relnamespace='public'::regnamespace
            AND (c.relname <> 'console_migrations' OR p.polname NOT IN ('console_marker_read','console_marker_insert','console_directory_update'))) THEN
        RAISE EXCEPTION 'foreign object in Console schema';
    END IF;
END $$;
