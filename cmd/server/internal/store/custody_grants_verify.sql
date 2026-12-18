-- Compare only against objects built from the embedded SQL in this savepoint.
-- Never resolve a type, operator, or function through the existing schema.
SET LOCAL search_path = pg_catalog;
DO $$
BEGIN
    -- Accept the exact 013 invoker or the exact post-separation definer on
    -- replay. The real function is elevated only AFTER this comparison.
    IF (SELECT prosecdef FROM pg_catalog.pg_proc
        WHERE oid='public.console_guard_access_app()'::pg_catalog.regprocedure) THEN
        ALTER FUNCTION console_custody_reference.console_guard_access_app()
            SECURITY DEFINER SET search_path = pg_catalog, console_custody_reference, pg_temp;
    END IF;

    -- Preserve the entire body, signature, language, owner and execution
    -- properties. ACLs are reconciled independently. Only the trusted side's
    -- exact schema-bound search_path is normalized, never PL/pgSQL source.
    IF EXISTS (
        WITH definitions AS (
            SELECT n.nspname AS schema_name,
                (pg_catalog.to_jsonb(p) - ARRAY['oid','pronamespace','proacl','proconfig']) ||
                pg_catalog.jsonb_build_object('proconfig', CASE WHEN n.nspname='console_custody_reference'
                    THEN pg_catalog.array_replace(p.proconfig,
                        'search_path=pg_catalog, console_custody_reference, pg_temp', 'search_path=pg_catalog, public, pg_temp')
                    ELSE p.proconfig END) AS definition
            FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
            WHERE n.nspname IN ('public','console_custody_reference') AND p.proowner=session_user::pg_catalog.regrole
            UNION ALL
            -- With neither schema visible, PostgreSQL qualifies the table and
            -- handler. Preserve WHEN, column restrictions, arguments, timing,
            -- trigger name, event set and enable state, including extra guards.
            SELECT n.nspname, pg_catalog.jsonb_build_object('enabled',t.tgenabled,'trigger',
                CASE WHEN n.nspname='console_custody_reference' THEN
                    pg_catalog.replace(pg_catalog.replace(pg_catalog.pg_get_triggerdef(t.oid),
                        ' ON console_custody_reference.', ' ON public.'),
                        ' EXECUTE FUNCTION console_custody_reference.', ' EXECUTE FUNCTION public.')
                ELSE pg_catalog.pg_get_triggerdef(t.oid) END)
            FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
                JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname IN ('public','console_custody_reference') AND NOT t.tgisinternal
        ) SELECT FROM definitions GROUP BY definition
          HAVING count(*) FILTER (WHERE schema_name='public') <> count(*) FILTER (WHERE schema_name='console_custody_reference')
    ) THEN
        RAISE EXCEPTION 'unexpected Console function or trigger definition';
    END IF;
END $$;
