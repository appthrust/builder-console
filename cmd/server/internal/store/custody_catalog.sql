-- PostgreSQL 17, search_path = pg_catalog, pg_temp. Deparse references to
-- names, never hash OIDs, catalog row order, statistics or application data.
-- custodyGuard independently rejects foreign objects, except the provider's
-- postgres-owned pg_stat_statements objects and restricted invoker RPC.
WITH tables AS (
    SELECT oid, relname, relowner, relacl, relrowsecurity, relforcerowsecurity
    FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' AND relowner=session_user::regrole
), functions AS (
    SELECT oid, proowner, proacl, proconfig FROM pg_proc
    WHERE pronamespace='public'::regnamespace AND proowner=session_user::regrole
), objects(kind, object_name, column_name, owner_id, acl) AS (
    SELECT 'database'::text, ''::text, ''::text, datdba, coalesce(datacl, acldefault('d', datdba))
    FROM pg_database WHERE datname=current_database()
    UNION ALL
    SELECT 'schema', nspname, '', nspowner, coalesce(nspacl, acldefault('n', nspowner))
    FROM pg_namespace WHERE nspname='public'
    UNION ALL
    SELECT 'table', relname, '', relowner, coalesce(relacl, acldefault('r', relowner)) FROM tables
    UNION ALL
    SELECT 'column', t.relname, a.attname, t.relowner, a.attacl
    FROM tables t JOIN pg_attribute a ON a.attrelid=t.oid WHERE a.attacl IS NOT NULL
    UNION ALL
    SELECT 'function', oid::regprocedure::text, '', proowner, coalesce(proacl, acldefault('f', proowner)) FROM functions
), facts(fact) AS (
    -- The owner is identified by its relationship to the object. PUBLIC is a
    -- distinct principal, not a spelling that could collide with a role name.
    SELECT jsonb_build_array('acl', o.kind, o.object_name, o.column_name,
        CASE WHEN a.grantor<>o.owner_id THEN pg_get_userbyid(a.grantor) END,
        a.grantee=0, CASE WHEN a.grantee NOT IN (0,o.owner_id) THEN pg_get_userbyid(a.grantee) END,
        a.privilege_type, a.is_grantable)
    FROM objects o CROSS JOIN LATERAL aclexplode(o.acl) a
    WHERE NOT (a.grantor=o.owner_id AND NOT a.is_grantable
        AND pg_get_userbyid(a.grantee) IN ('appthrust_postgrest','appthrust_postgrest_editor')
        AND ((o.kind='database' AND a.privilege_type='CONNECT') OR (o.kind='schema' AND a.privilege_type='USAGE')))
    UNION ALL
    SELECT jsonb_build_array('role', CASE WHEN rolname<>session_user THEN rolname END, rolinherit, rolconnlimit)
    FROM pg_roles WHERE rolname=session_user OR starts_with(rolname, 'console_')
    UNION ALL
    SELECT jsonb_build_array('table', relname, relrowsecurity, relforcerowsecurity) FROM tables
    UNION ALL
    -- A table-level grant also covers newly added columns. Include column
    -- definitions and the keys that make the source marker unambiguous.
    SELECT jsonb_build_array('column', t.relname, a.attname, format_type(a.atttypid,a.atttypmod),
        CASE WHEN a.attcollation<>0 THEN a.attcollation::regcollation::text END,
        a.attnotnull, a.attidentity, a.attgenerated, pg_get_expr(d.adbin,d.adrelid))
    FROM tables t JOIN pg_attribute a ON a.attrelid=t.oid
        LEFT JOIN pg_attrdef d ON d.adrelid=t.oid AND d.adnum=a.attnum
    WHERE a.attnum>0 AND NOT a.attisdropped
    UNION ALL
    SELECT jsonb_build_array('constraint', t.relname, c.conname, c.convalidated, pg_get_constraintdef(c.oid))
    FROM tables t JOIN pg_constraint c ON c.conrelid=t.oid
    UNION ALL
    SELECT jsonb_build_array('index', t.relname, i.indisvalid, i.indisready, i.indislive, pg_get_indexdef(i.indexrelid))
    FROM tables t JOIN pg_index i ON i.indrelid=t.oid
    UNION ALL
    SELECT jsonb_build_array('function', pg_get_functiondef(oid), proconfig) FROM functions
    UNION ALL
    -- Internal FK trigger names contain installation-specific numbers. Their
    -- constraints above bind the referenced columns and actions; keep the
    -- associated handler, events, timing and enabled state here as well.
    SELECT jsonb_build_array('trigger', t.relname, g.tgenabled, g.tgfoid::regprocedure::text,
        g.tgtype, g.tgdeferrable, g.tginitdeferred, c.conname,
        CASE WHEN NOT g.tgisinternal THEN pg_get_triggerdef(g.oid) END)
    FROM tables t JOIN pg_trigger g ON g.tgrelid=t.oid LEFT JOIN pg_constraint c ON c.oid=g.tgconstraint
    UNION ALL
    SELECT jsonb_build_array('policy', t.relname, p.polname, p.polcmd, p.polpermissive,
        ARRAY(SELECT (CASE WHEN id<>0 THEN pg_get_userbyid(id)::text END) COLLATE "C"
            FROM unnest(p.polroles) AS roles(id) ORDER BY 1),
        pg_get_expr(p.polqual,p.polrelid), pg_get_expr(p.polwithcheck,p.polrelid))
    FROM tables t JOIN pg_policy p ON p.polrelid=t.oid
)
-- Each JSON value occupies one line even when a function body spans many.
SELECT encode(sha256(convert_to(string_agg(fact::text, E'\n' ORDER BY fact::text COLLATE "C"), 'UTF8')), 'hex')
FROM facts
HAVING current_setting('server_version_num')::int / 10000 = 17
    AND current_setting('transaction_read_only')='on'
    AND current_setting('row_security')='on' AND current_setting('session_replication_role')='origin'
    AND NOT EXISTS (SELECT FROM pg_operator WHERE oprnamespace='public'::regnamespace)
    AND NOT EXISTS (SELECT FROM pg_db_role_setting s, unnest(s.setconfig) setting
        WHERE s.setrole=0 AND s.setdatabase=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND split_part(setting,'=',1) IN ('row_security','session_replication_role','role','session_authorization','search_path'))
    AND NOT EXISTS (SELECT FROM pg_parameter_acl p, aclexplode(p.paracl) a
        WHERE a.grantee IN (0,session_user::regrole,'console_web'::regrole,'console_hold'::regrole,'console_history'::regrole))
    -- These predefined roles convey data privileges without an object ACL.
    AND NOT EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member
        WHERE NOT r.rolsuper AND m.roleid IN ('pg_read_all_data'::regrole,'pg_write_all_data'::regrole));
