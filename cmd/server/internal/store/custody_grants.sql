-- The guard has established a dedicated, owner-controlled public schema.
-- Reset only Console ACLs, including grants left by CNPG broker defaults.
-- In particular, do not touch the provider's own procedures or extensions.
DO $$
DECLARE
    grantees text;
BEGIN
    SELECT 'PUBLIC, ' || string_agg(quote_ident(rolname), ', ') INTO grantees FROM pg_roles
        WHERE rolname IN ('console_web','console_hold','console_history',
            'appthrust_postgrest','appthrust_postgrest_editor','appthrust_postgrest_authenticator');
    EXECUTE format('REVOKE ALL ON TABLE
        console_schema_migrations, console_migrations, groups, people, memberships,
        apps, app_owners, redirects, app_access_requests, app_comments, app_screenshots, app_comment_seen,
        build_prompt_versions, build_sessions, build_turns, build_spec_revisions, build_turn_attempts,
        build_session_effects, build_command_receipts, build_turn_progress, conversation_settings,
        retired_app_access_decisions, console_access_holds FROM %s', grantees);
    EXECUTE format('REVOKE ALL ON FUNCTION build_immutable_payload(), console_guard_access_writer(),
        console_guard_access_app(), console_guard_hold_app(), console_guard_hold_source(), console_guard_hold_receipt(),
        console_begin_access_hold(text,jsonb,text,text,text,timestamptz,boolean),
        console_pin_access_hold(text,jsonb,text,boolean), console_revoke_access_hold(text,jsonb,text) FROM %s', grantees);
    -- TEMP is normally inherited from PUBLIC; an individual REVOKE does not
    -- prevent a login from shadowing the source tables on its search path.
    EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC, console_web, console_hold, console_history', current_database());
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO console_web, console_hold, console_history', current_database());
END $$;
GRANT USAGE ON SCHEMA public TO console_web, console_hold, console_history;

-- Migration 013 archives a legacy decision on app deletion. Only its trusted
-- trigger may append the receipt; a web login must never be able to forge one.
ALTER FUNCTION console_guard_access_app() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- RecordAccessSource retries INSERT ... ON CONFLICT DO NOTHING on every web
-- boot. The locked, verified primary key is already present. No consumer can
-- delete or rename it; only the independent Directory import row can change.
ALTER TABLE console_migrations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS console_marker_read ON console_migrations;
DROP POLICY IF EXISTS console_marker_insert ON console_migrations;
DROP POLICY IF EXISTS console_directory_update ON console_migrations;
CREATE POLICY console_marker_read ON console_migrations FOR SELECT TO console_web, console_history
    USING (name IN ('application_iam_source','directory_import'));
CREATE POLICY console_marker_insert ON console_migrations FOR INSERT TO console_web
    WITH CHECK (name IN ('application_iam_source','directory_import'));
CREATE POLICY console_directory_update ON console_migrations FOR UPDATE TO console_web
    USING (name='directory_import') WITH CHECK (name='directory_import');
GRANT SELECT (version) ON console_schema_migrations TO console_web;
GRANT SELECT, INSERT, UPDATE (result,at) ON console_migrations TO console_web;
GRANT SELECT ON groups, people, memberships TO console_web;

-- The invoker guard on app_owners and app_access_requests also reads the
-- hold pointer FOR SHARE. Neither the pointer nor the migration state is DML.
GRANT SELECT (id,group_id,slug,display_name,description,icon,tags,stack_id,app_name,share_scope,share_group_ids,
        share_extra_person_ids,created_by,created_at,updated_at,guide,capabilities,contribution_scope,management_group_id,
        personal_path,lifecycle_operation_id,application_id,application_iam,application_iam_target,application_iam_hold),
    INSERT (id,group_id,slug,display_name,description,icon,tags,app_name,share_scope,share_group_ids,
        share_extra_person_ids,created_by,guide,capabilities,contribution_scope,management_group_id),
    UPDATE (group_id,slug,display_name,description,icon,tags,share_scope,share_group_ids,share_extra_person_ids,
        guide,capabilities,contribution_scope,updated_at,lifecycle_operation_id,stack_id,app_name,application_id),
    DELETE ON apps TO console_web;
GRANT SELECT, INSERT, DELETE ON app_owners, redirects TO console_web;
GRANT SELECT, INSERT (id,app_id,requester_id,message,status,requested_at), UPDATE (status,decided_by,decided_at)
    ON app_access_requests TO console_web;
GRANT SELECT, INSERT (id,app_id,author_id,body), UPDATE (deleted_at,deleted_by) ON app_comments TO console_web;
GRANT SELECT, INSERT, UPDATE (last_seen_at) ON app_comment_seen TO console_web;
GRANT SELECT, INSERT (id,app_id,position,content_type,bytes,width,height,caption,created_by), UPDATE (position), DELETE
    ON app_screenshots TO console_web;

-- Build sessions use the same serving login, including retention redaction.
GRANT SELECT, INSERT ON build_prompt_versions TO console_web;
GRANT SELECT, INSERT (id,installation_id,project_id,owner_issuer,owner_subject,group_id,owner_person_id,initial_intent,
        locale,version,lifecycle,current_spec_revision,init_stage,projection,created_at,updated_at),
    UPDATE (version,lifecycle,current_spec_revision,last_ordinal,active_turn_id,platform_draft_id,conversation_workspace_id,
        workspace_epoch,init_stage,projection,planned_spec_revision,draft_etag,publish_preferences,failure,updated_at,
        archived_at,ended_at,initial_intent) ON build_sessions TO console_web;
GRANT SELECT, INSERT (id,session_id,ordinal,kind,request,request_sha256,idempotency_key,base_spec_revision,prompt_version,
        state,attempt,frozen_spec_revision,created_at,updated_at),
    UPDATE (state,attempt,reply,proposed_spec_markdown,resolution,platform_generation_id,failure,updated_at,request)
    ON build_turns TO console_web;
GRANT SELECT, INSERT, UPDATE (markdown) ON build_spec_revisions TO console_web;
GRANT SELECT, INSERT (turn_id,attempt,workspace_id,request_body,request_sha256,idempotency_key,state,created_at,updated_at),
    UPDATE (operation_id,state,updated_at,output_observations,validation_errors,raw_output,result_sha256,imported_result,request_body),
    DELETE ON build_turn_attempts TO console_web;
GRANT SELECT, INSERT (id,session_id,turn_id,kind,idempotency_key,request_sha256,request_body,expected_draft_etag,state,created_at,updated_at),
    UPDATE (state,lease_token,lease_until,updated_at,result,request_body), DELETE ON build_session_effects TO console_web;
GRANT SELECT, INSERT, UPDATE (result), DELETE ON build_command_receipts TO console_web;
GRANT SELECT, INSERT, UPDATE (observed_at,snapshot) ON build_turn_progress TO console_web;
GRANT SELECT, INSERT (installation_id,project_id), UPDATE (mode,allowlist,version,updated_at,updated_by)
    ON conversation_settings TO console_web;

-- The custodian never reads the source, decisions or hold receipts directly.
GRANT EXECUTE ON FUNCTION console_begin_access_hold(text,jsonb,text,text,text,timestamptz,boolean),
    console_pin_access_hold(text,jsonb,text,boolean), console_revoke_access_hold(text,jsonb,text) TO console_hold;

-- Platform reads the app FOR UPDATE before re-reading its children. PostgreSQL
-- accepts a column UPDATE privilege for that lock; no table UPDATE is needed.
GRANT SELECT (id,application_iam,application_iam_plan,application_iam_target,stack_id,app_name,application_id,
        management_group_id,share_scope,share_group_ids,share_extra_person_ids),
    UPDATE (application_iam,application_iam_target,application_iam_plan) ON apps TO console_history;
GRANT SELECT (name,result) ON console_migrations TO console_history;
GRANT SELECT (id,subject) ON people TO console_history;
GRANT SELECT ON app_owners, app_access_requests TO console_history;

-- Do not silently retain a foreign reader, another writer or a grant option.
DO $$
BEGIN
    IF EXISTS (
        WITH grants AS (
            SELECT a.grantee, a.is_grantable FROM pg_class c, aclexplode(c.relacl) a
             WHERE c.relnamespace='public'::regnamespace AND c.relowner=session_user::regrole
            UNION ALL
            SELECT a.grantee, a.is_grantable FROM pg_class c JOIN pg_attribute col ON col.attrelid=c.oid, aclexplode(col.attacl) a
             WHERE c.relnamespace='public'::regnamespace AND c.relowner=session_user::regrole
            UNION ALL
            SELECT a.grantee, a.is_grantable FROM pg_proc p, aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
             WHERE p.pronamespace='public'::regnamespace AND p.proowner=session_user::regrole
        ) SELECT FROM grants WHERE grantee<>session_user::regrole AND (is_grantable OR
            grantee NOT IN ('console_web'::regrole,'console_hold'::regrole,'console_history'::regrole))
    ) OR EXISTS (
        SELECT FROM pg_roles r WHERE r.rolname IN ('console_web','console_hold','console_history') AND (
            has_database_privilege(r.oid,current_database(),'TEMPORARY,CREATE') OR
            NOT has_database_privilege(r.oid,current_database(),'CONNECT') OR
            NOT has_schema_privilege(r.oid,'public','USAGE') OR
            EXISTS (SELECT FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind='r'
                AND (has_table_privilege(r.oid,c.oid,'TRUNCATE,TRIGGER') OR
                    (r.rolname='console_hold' AND (has_table_privilege(r.oid,c.oid,'DELETE')
                        OR has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))))) OR
            EXISTS (SELECT FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proowner=session_user::regrole
                AND has_function_privilege(r.oid,p.oid,'EXECUTE') IS DISTINCT FROM
                    (r.rolname='console_hold' AND p.proname IN ('console_begin_access_hold','console_pin_access_hold','console_revoke_access_hold'))))
    ) THEN
        RAISE EXCEPTION 'unexpected Console custody privileges';
    END IF;
END $$;
