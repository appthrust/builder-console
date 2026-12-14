-- An empty state is an untouched Console app. The migration writer locks this
-- exact row FOR UPDATE before taking its final snapshot. Do not recreate the
-- old people foreign keys: migration 006 made those IDs Directory references.
ALTER TABLE apps
    ADD COLUMN application_iam text NOT NULL DEFAULT '',
    ADD COLUMN application_iam_target jsonb,
    ADD COLUMN application_iam_plan text,
    ADD CONSTRAINT application_iam_state CHECK (
        (application_iam = '' AND application_iam_target IS NULL AND application_iam_plan IS NULL)
        OR (application_iam IN ('frozen', 'platform') AND stack_id IS NOT NULL
            AND application_iam_plan IS NOT NULL AND application_iam_plan ~ '^[0-9a-f]{64}$'
            AND application_iam_target IS NOT NULL AND jsonb_typeof(application_iam_target) = 'object'
            AND COALESCE(application_iam_target->>'app','') <> ''
            AND COALESCE(application_iam_target->'target'->>'applicationUid','') <> '')
    );

CREATE FUNCTION console_guard_access_writer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    parent_id text;
    authority text;
BEGIN
    IF TG_OP = 'DELETE' THEN
        parent_id := OLD.app_id;
    ELSE
        parent_id := NEW.app_id;
    END IF;
    -- Serialize even writes from an older running Console. A pending approval's
    -- app update and decision share a transaction, so both drain or both abort.
    SELECT application_iam INTO authority FROM apps WHERE id = parent_id FOR SHARE;
    IF authority <> '' OR (TG_OP = 'UPDATE' AND OLD.app_id <> NEW.app_id)
       OR (TG_OP = 'DELETE' AND TG_TABLE_NAME = 'app_access_requests' AND authority IS NOT NULL) THEN
        RAISE EXCEPTION 'Console access record protected' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER console_guard_access_request BEFORE INSERT OR UPDATE OR DELETE ON app_access_requests
    FOR EACH ROW EXECUTE FUNCTION console_guard_access_writer();
CREATE TRIGGER console_guard_access_owner BEFORE INSERT OR UPDATE OR DELETE ON app_owners
    FOR EACH ROW EXECUTE FUNCTION console_guard_access_writer();

-- Retirement may remove the Platform object before the Console record. Keep
-- decision facts, never messages, outside the app's cascading foreign keys.
-- These receipts cannot be used as grants or imported into a replacement.
CREATE TABLE retired_app_access_decisions (
    request_id text PRIMARY KEY,
    app_id text NOT NULL,
    requester_id text NOT NULL,
    requested_at timestamptz NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('approved', 'declined', 'cancelled')),
    decided_at timestamptz NOT NULL,
    decided_by text
);

CREATE FUNCTION console_guard_access_app() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.application_iam = 'frozen' THEN
            RAISE EXCEPTION 'Application access migration in progress' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
        END IF;
        IF OLD.application_iam = '' THEN
            INSERT INTO retired_app_access_decisions
                (request_id, app_id, requester_id, requested_at, outcome, decided_at, decided_by)
            SELECT id, app_id, requester_id, requested_at,
                CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END,
                COALESCE(decided_at, transaction_timestamp()), decided_by
            FROM app_access_requests WHERE app_id = OLD.id;
        END IF;
        RETURN OLD;
    END IF;
    IF (NEW.application_iam <> OLD.application_iam AND NOT (
            (OLD.application_iam = '' AND NEW.application_iam = 'frozen') OR
            (OLD.application_iam = 'frozen' AND NEW.application_iam = 'platform')))
       OR (OLD.application_iam <> '' AND (NEW.application_iam_target, NEW.application_iam_plan)
            IS DISTINCT FROM (OLD.application_iam_target, OLD.application_iam_plan))
       OR (NEW.application_iam <> '' AND
            (NEW.stack_id, NEW.app_name, NEW.application_id, NEW.management_group_id, NEW.share_scope,
             NEW.share_group_ids, NEW.share_extra_person_ids) IS DISTINCT FROM
            (OLD.stack_id, OLD.app_name, OLD.application_id, OLD.management_group_id, OLD.share_scope,
             OLD.share_group_ids, OLD.share_extra_person_ids)) THEN
        RAISE EXCEPTION 'Console access is frozen' USING ERRCODE = '23514', CONSTRAINT = 'console_application_iam';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER console_guard_access_app BEFORE UPDATE OR DELETE ON apps
    FOR EACH ROW EXECUTE FUNCTION console_guard_access_app();
