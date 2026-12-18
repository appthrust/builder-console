-- A publication hold precedes, and is not, the confirmed 013 history plan.
-- Keep the receipt outside the app's cascading keys. Expiry ends permission to
-- issue a proof, not the write fence: a publication might already be reserved.
CREATE TABLE console_access_holds (
    hold_name text PRIMARY KEY,
    target jsonb NOT NULL,
    app_name text NOT NULL,
    owner_person text NOT NULL,
    issuer text NOT NULL,
    issued_at timestamptz NOT NULL,
    issued_by name NOT NULL DEFAULT session_user,
    expires_at timestamptz NOT NULL CHECK (isfinite(expires_at) AND expires_at > issued_at),
    proof_uid text,
    pinned_at timestamptz,
    pinned_by name,
    revoking_at timestamptz,
    revoking_by name,
    revoked_at timestamptz,
    revoked_by name,
    transferred_at timestamptz,
    transferred_by name,
    application_iam_plan text,
    CHECK ((proof_uid IS NULL) = (pinned_at IS NULL)),
    CHECK ((pinned_at IS NULL) = (pinned_by IS NULL)),
    CHECK ((revoking_at IS NULL) = (revoking_by IS NULL)),
    CHECK (revoking_at IS NULL OR pinned_at IS NOT NULL),
    CHECK (revoked_at IS NULL OR revoking_at IS NOT NULL),
    CHECK (transferred_at IS NULL OR pinned_at IS NOT NULL),
    CHECK (revoked_at IS NULL OR transferred_at IS NULL),
    CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
    CHECK ((transferred_at IS NULL) = (transferred_by IS NULL)),
    CHECK ((transferred_at IS NULL) = (application_iam_plan IS NULL))
);
REVOKE ALL ON console_access_holds FROM PUBLIC;
CREATE UNIQUE INDEX console_one_access_hold ON console_access_holds ((target->>'consoleAppID'))
    WHERE revoked_at IS NULL AND transferred_at IS NULL;

-- Publishing the pointer on the locked parent also invalidates stale writer
-- snapshots. A side-table lookup alone would miss a concurrent issuance.
ALTER TABLE apps ADD COLUMN application_iam_hold text REFERENCES console_access_holds(hold_name);

CREATE FUNCTION console_guard_hold_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    -- Append exactly one fact. Proof retirement and history transfer can
    -- happen in either order; neither may rewrite an earlier receipt.
    IF TG_OP = 'UPDATE' AND OLD.revoked_at IS NULL
       AND num_nonnulls(NEW.pinned_at, NEW.revoking_at, NEW.revoked_at, NEW.transferred_at)
           = num_nonnulls(OLD.pinned_at, OLD.revoking_at, OLD.revoked_at, OLD.transferred_at) + 1
       AND (OLD.pinned_at IS NULL OR (NEW.proof_uid, NEW.pinned_at, NEW.pinned_by)
            IS NOT DISTINCT FROM (OLD.proof_uid, OLD.pinned_at, OLD.pinned_by))
       AND (OLD.revoking_at IS NULL OR (NEW.revoking_at, NEW.revoking_by)
            IS NOT DISTINCT FROM (OLD.revoking_at, OLD.revoking_by))
       AND (OLD.transferred_at IS NULL OR (NEW.transferred_at, NEW.transferred_by, NEW.application_iam_plan)
            IS NOT DISTINCT FROM (OLD.transferred_at, OLD.transferred_by, OLD.application_iam_plan))
       AND (NEW.hold_name, NEW.target, NEW.app_name, NEW.owner_person, NEW.issuer, NEW.issued_at, NEW.issued_by, NEW.expires_at)
          IS NOT DISTINCT FROM
           (OLD.hold_name, OLD.target, OLD.app_name, OLD.owner_person, OLD.issuer, OLD.issued_at, OLD.issued_by, OLD.expires_at) THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Console hold receipt protected' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
END;
$$;
CREATE TRIGGER console_guard_hold_receipt BEFORE UPDATE OR DELETE ON console_access_holds
    FOR EACH ROW EXECUTE FUNCTION console_guard_hold_receipt();

-- RecordAccessSource is insert-once. A marker repair must not rebind an
-- outstanding proof; Directory import progress uses a different marker.
CREATE FUNCTION console_guard_hold_source() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' OR EXISTS (
        SELECT FROM console_access_holds WHERE revoked_at IS NULL AND transferred_at IS NULL
    ) THEN
        RAISE EXCEPTION 'Console hold source protected' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER console_guard_hold_source BEFORE UPDATE OR DELETE ON console_migrations
    FOR EACH ROW WHEN (OLD.name = 'application_iam_source') EXECUTE FUNCTION console_guard_hold_source();

-- Keep 013's owner/request lock and retirement semantics, including cascades
-- after a parent disappears. This also fences old Console binaries.
CREATE OR REPLACE FUNCTION console_guard_access_writer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    parent_id text;
    protected boolean;
BEGIN
    parent_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.app_id ELSE NEW.app_id END;
    SELECT application_iam <> '' OR application_iam_hold IS NOT NULL INTO protected
        FROM apps WHERE id = parent_id FOR SHARE;
    IF protected OR (TG_OP = 'UPDATE' AND OLD.app_id <> NEW.app_id)
       OR (TG_OP = 'DELETE' AND TG_TABLE_NAME = 'app_access_requests' AND protected IS NOT NULL) THEN
        RAISE EXCEPTION 'Console access record protected' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;

-- 013 still owns transition order, plan immutability and post-transfer
-- retirement. Ordinary apps don't need a hold or an additional mapping.
CREATE FUNCTION console_guard_hold_app() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    pin jsonb;
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.application_iam_hold IS NULL OR OLD.application_iam = 'platform' THEN RETURN OLD; END IF;
        RAISE EXCEPTION 'Console application held' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    IF NEW.application_iam_hold IS NULL AND (TG_OP = 'INSERT' OR OLD.application_iam_hold IS NULL) THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' OR
        (NEW.id, NEW.created_by, NEW.management_group_id, NEW.stack_id, NEW.app_name, NEW.application_id,
         NEW.lifecycle_operation_id, NEW.share_scope, NEW.share_group_ids, NEW.share_extra_person_ids, NEW.contribution_scope)
        IS DISTINCT FROM
        (OLD.id, OLD.created_by, OLD.management_group_id, OLD.stack_id, OLD.app_name, OLD.application_id,
         OLD.lifecycle_operation_id, OLD.share_scope, OLD.share_group_ids, OLD.share_extra_person_ids, OLD.contribution_scope) THEN
        RAISE EXCEPTION 'Console application held' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    IF NEW.application_iam_hold IS DISTINCT FROM OLD.application_iam_hold THEN
        -- Only attach a newly issued receipt or detach one already revoked
        -- by the custodian. Never swap two names or drop a transferred pin.
        IF OLD.application_iam <> '' OR NEW.application_iam <> ''
           OR (OLD.application_iam_hold IS NOT NULL AND NEW.application_iam_hold IS NOT NULL)
           OR NOT EXISTS (SELECT FROM console_access_holds
                WHERE hold_name = COALESCE(NEW.application_iam_hold, OLD.application_iam_hold)
                  AND target->>'consoleAppID' = OLD.id AND transferred_at IS NULL
                  AND (revoked_at IS NOT NULL) = (NEW.application_iam_hold IS NULL)) THEN
            RAISE EXCEPTION 'Console hold pointer protected' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
        END IF;
    ELSIF NEW.application_iam IS DISTINCT FROM OLD.application_iam THEN
        -- Match every common pin of ApplicationMigrationTarget and MigrationSpec.
        -- The organization trust domain is not the installation UID.
        SELECT h.target INTO pin FROM console_access_holds h
            JOIN console_migrations m ON m.name = 'application_iam_source'
                AND m.result->'project' = h.target#>'{projectRef,name}' AND m.result->'issuer' = to_jsonb(h.issuer)
            WHERE h.hold_name = OLD.application_iam_hold AND h.proof_uid IS NOT NULL
              AND h.revoked_at IS NULL AND h.transferred_at IS NULL
            FOR SHARE OF m;
        IF NOT FOUND OR (NEW.application_iam_target @> jsonb_build_object(
                'consoleAppId', pin->'consoleAppID', 'project', pin#>'{projectRef,name}', 'app', pin#>'{applicationRef,name}',
                'stackUid', pin#>'{stackRef,uid}', 'sourceUid', pin->'sourceUID',
                'target', jsonb_build_object('organizationUid', pin#>'{organizationRef,uid}',
                    'projectUid', pin#>'{projectRef,uid}', 'applicationUid', pin#>'{applicationRef,uid}',
                    'accessUid', pin->'accessUID'))) IS NOT TRUE THEN
            RAISE EXCEPTION 'Console hold target mismatch' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
        END IF;
        IF NEW.application_iam = 'platform' THEN
            UPDATE console_access_holds SET transferred_at = clock_timestamp(), transferred_by = session_user,
                application_iam_plan = NEW.application_iam_plan WHERE hold_name = OLD.application_iam_hold;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER console_access_hold_app BEFORE INSERT OR UPDATE OR DELETE ON apps
    FOR EACH ROW EXECUTE FUNCTION console_guard_hold_app();

CREATE FUNCTION console_begin_access_hold(hold_name text, target jsonb, app_name text,
    owner_person text, issuer text, expires_at timestamptz, existing_proof boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    label_pattern CONSTANT text := '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$';
    ref jsonb;
    held text;
    issued timestamptz;
BEGIN
    -- Only retain the typed, bounded identity fields, never arbitrary JSON.
    IF (existing_proof IS NOT NULL AND hold_name ~ label_pattern AND app_name ~ label_pattern
        AND btrim(owner_person) <> '' AND btrim(issuer) <> ''
        AND target = jsonb_build_object('consoleAppID', target->>'consoleAppID', 'sourceUID', target->>'sourceUID',
            'installationUID', target->>'installationUID', 'accessUID', target->>'accessUID',
            'organizationRef', target->'organizationRef', 'projectRef', target->'projectRef',
            'applicationRef', target->'applicationRef', 'stackRef', target->'stackRef')
        AND target->>'consoleAppID' ~ '^[^[:space:]]{1,128}$' AND target->>'sourceUID' ~ '^[^[:space:]]{1,128}$'
        AND target->>'installationUID' ~ '^[^[:space:]]{1,128}$' AND target->>'accessUID' ~ '^[^[:space:]]{1,128}$') IS NOT TRUE THEN
        RAISE EXCEPTION 'Invalid Console hold' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    FOREACH ref IN ARRAY ARRAY[target->'organizationRef', target->'projectRef', target->'applicationRef', target->'stackRef'] LOOP
        IF (ref = jsonb_build_object('name', ref->>'name', 'uid', ref->>'uid')
            AND ref->>'name' ~ label_pattern AND ref->>'uid' ~ '^[^[:space:]]{1,128}$') IS NOT TRUE THEN
            RAISE EXCEPTION 'Invalid Console hold reference' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
        END IF;
    END LOOP;

    -- Take the same lock as the history job, then use a fresh snapshot for
    -- child rows. A prior owner transaction may have just committed.
    SELECT a.application_iam_hold INTO held FROM apps a
        WHERE a.id = $2->>'consoleAppID' AND a.app_name = $3 AND a.application_iam = ''
          AND a.stack_id = $2#>>'{stackRef,name}' AND a.application_id = $2#>>'{applicationRef,name}'
          AND a.management_group_id IS NULL AND a.share_scope = 'private'
          AND cardinality(a.share_group_ids) = 0 AND cardinality(a.share_extra_person_ids) = 0
        FOR UPDATE;
    IF NOT FOUND OR current_setting('transaction_isolation') <> 'read committed'
       OR ARRAY(SELECT person_id FROM app_owners WHERE app_id = $2->>'consoleAppID') IS DISTINCT FROM ARRAY[$4] THEN
        RAISE EXCEPTION 'Console hold source mismatch' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    PERFORM 1 FROM console_migrations m WHERE m.name = 'application_iam_source'
        AND m.result->'project' = $2#>'{projectRef,name}' AND m.result->'issuer' = to_jsonb($5) FOR SHARE;
    IF NOT FOUND OR (EXISTS (SELECT FROM people) AND NOT EXISTS (
        SELECT FROM console_migrations WHERE name = 'directory_import' AND result->'conflicts' = '[]'::jsonb)) THEN
        RAISE EXCEPTION 'Console hold identity mismatch' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    issued := clock_timestamp();
    IF (isfinite(expires_at) AND expires_at > issued) IS NOT TRUE THEN
        RAISE EXCEPTION 'Invalid Console hold lifetime' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    -- A rejected Create can retry an unpinned guard. A lost successful
    -- Create must find the original guard, never reconstruct it from a
    -- live proof. Once pinned, disappearance cannot authorize a new Create.
    IF held = $1 AND EXISTS (SELECT FROM console_access_holds h WHERE h.hold_name = $1
        AND h.target = $2 AND h.app_name = $3 AND h.owner_person = $4 AND h.issuer = $5 AND h.expires_at = $6
        AND ($7 OR h.proof_uid IS NULL) AND h.revoking_at IS NULL
        AND h.revoked_at IS NULL AND h.transferred_at IS NULL) THEN
        RETURN;
    END IF;
    IF held IS NOT NULL OR existing_proof THEN
        RAISE EXCEPTION 'Console hold cannot be reissued' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    INSERT INTO console_access_holds(hold_name, target, app_name, owner_person, issuer, expires_at, issued_at)
        VALUES ($1, $2, $3, $4, $5, $6, issued) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Console hold already reserved' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    UPDATE apps SET application_iam_hold = $1 WHERE id = $2->>'consoleAppID';
    IF NOT FOUND OR expires_at <= clock_timestamp() THEN
        RAISE EXCEPTION 'Console hold issuance failed' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
END;
$$;

-- Pin only after exact readback. Before DELETE, commit the one-way intent
-- against that UID. A lost DELETE must leave the source closed to reissue.
CREATE FUNCTION console_pin_access_hold(hold_name text, target jsonb, proof_uid text, revoking boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    authority text;
    recorded text;
    deleting boolean;
    deadline timestamptz;
BEGIN
    SELECT a.application_iam INTO authority FROM apps a
        WHERE a.id = $2->>'consoleAppID' AND a.application_iam_hold = $1 FOR UPDATE;
    IF NOT FOUND OR revoking IS NULL OR (proof_uid <> '*' AND proof_uid ~ '^[^[:space:]]{1,128}$') IS NOT TRUE THEN
        RAISE EXCEPTION 'Invalid Console hold proof' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    SELECT h.proof_uid, h.revoking_at IS NOT NULL, h.expires_at INTO recorded, deleting, deadline
        FROM console_access_holds h WHERE h.hold_name = $1 AND h.target = $2 AND h.revoked_at IS NULL
          AND (h.transferred_at IS NOT NULL) = (authority = 'platform') FOR UPDATE;
    IF NOT FOUND OR (recorded IS NOT NULL AND recorded <> proof_uid) THEN
        RAISE EXCEPTION 'Console hold proof mismatch' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    IF revoking THEN
        IF recorded IS NULL THEN
            RAISE EXCEPTION 'Console hold proof not pinned' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
        END IF;
        IF NOT deleting THEN
            UPDATE console_access_holds h SET revoking_at = clock_timestamp(), revoking_by = session_user
                WHERE h.hold_name = $1;
        END IF;
    ELSIF deleting OR authority <> '' OR deadline <= clock_timestamp() THEN
        RAISE EXCEPTION 'Console hold proof closed' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    ELSIF recorded IS NULL THEN
        UPDATE console_access_holds h SET proof_uid = $3, pinned_at = clock_timestamp(), pinned_by = session_user
            WHERE h.hold_name = $1;
    END IF;
END;
$$;

-- The custodian removes the exact external proof and excludes a reservation
-- before invoking this. A timeout or expiry is never an implicit release.
CREATE FUNCTION console_revoke_access_hold(hold_name text, target jsonb, proof_uid text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM 1 FROM apps WHERE id = $2->>'consoleAppID' AND application_iam_hold = $1 AND application_iam = '' FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'No releasable Console hold' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    UPDATE console_access_holds h SET revoked_at = clock_timestamp(), revoked_by = session_user
        WHERE h.hold_name = $1 AND h.target = $2 AND h.proof_uid = $3 AND h.revoking_at IS NOT NULL
          AND h.revoked_at IS NULL AND h.transferred_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Console hold target mismatch' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    UPDATE apps SET application_iam_hold = NULL WHERE id = $2->>'consoleAppID';
END;
$$;

-- The offline schema owner grants only USAGE and the three entry points to
-- the custodian. Neither the Console runtime nor the history job needs them.
REVOKE ALL ON FUNCTION console_begin_access_hold(text,jsonb,text,text,text,timestamptz,boolean),
    console_pin_access_hold(text,jsonb,text,boolean), console_revoke_access_hold(text,jsonb,text),
    console_guard_hold_app(), console_guard_hold_receipt(), console_guard_hold_source() FROM PUBLIC;

-- Bind to this installation's trusted schema, not the caller's search_path.
-- Explicitly place pg_temp last to prevent temporary table shadowing.
DO $$
DECLARE
    signature text;
BEGIN
    FOREACH signature IN ARRAY ARRAY['console_begin_access_hold(text,jsonb,text,text,text,timestamptz,boolean)',
        'console_pin_access_hold(text,jsonb,text,boolean)', 'console_revoke_access_hold(text,jsonb,text)',
        'console_guard_hold_app()', 'console_guard_hold_source()', 'console_guard_access_writer()'] LOOP
        EXECUTE format('ALTER FUNCTION %I.%s SET search_path = pg_catalog, %I, pg_temp',
            current_schema(), signature, current_schema());
    END LOOP;
END;
$$;
