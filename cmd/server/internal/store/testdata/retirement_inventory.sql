-- One Console schema, one MVCC snapshot, no app filter. In a fresh psql
-- session with a trusted search_path and a SELECT-only role, use:
--   BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
--   SET LOCAL row_security = off;
--   SET LOCAL builder_console.iam_retirement_plans = :'plans';
--   \i cmd/server/internal/store/testdata/retirement_inventory.sql
--   COMMIT;
-- plans: JSON array of the independently retained successful MigrationPlan
-- outputs (state=platform), one per expected app. Without it the inventory
-- still runs but cannot match. Treat any query error as missing evidence.
--
-- This compares local markers and counts only. It does not authenticate the
-- plans, verify Platform receipts/history, or measure old route reads/writes.
-- Separately reconcile the full estate, archived history, retention/holds,
-- restore tests and continuous post-cutover telemetry before any removal.
WITH expected AS (
    SELECT plan,
           count(*) OVER (PARTITION BY plan->>'consoleAppId') AS app_copies,
           count(*) OVER (PARTITION BY plan#>>'{target,applicationUid}') AS target_copies
    FROM jsonb_array_elements(COALESCE(NULLIF(current_setting(
        'builder_console.iam_retirement_plans', true), ''), '[]')::jsonb) AS e(plan)
), source AS (
    -- 006 detached Directory IDs. Do not join requesters or deciders to people.
    SELECT result->>'project' AS project
    FROM console_migrations
    WHERE name = 'application_iam_source'
      AND jsonb_typeof(result->'project') = 'string' AND jsonb_typeof(result->'issuer') = 'string'
      AND btrim(result->>'project') <> '' AND btrim(result->>'issuer') <> ''
      AND (NOT EXISTS (SELECT FROM people) OR EXISTS (
          SELECT FROM console_migrations WHERE name = 'directory_import' AND result->'conflicts' = '[]'::jsonb
      ))
), history AS (
    SELECT app_id, count(*) AS requests,
           count(*) FILTER (WHERE status = 'approved') AS approved,
           count(*) FILTER (WHERE status = 'declined') AS declined,
           count(*) FILTER (WHERE status = 'pending') AS pending,
           count(*) FILTER (WHERE btrim(id) = '' OR btrim(requester_id) = ''
               OR NOT isfinite(requested_at) OR requested_at > statement_timestamp()
               OR (status = 'pending' AND decided_by IS NOT NULL)
               OR (status <> 'pending' AND (COALESCE(btrim(decided_by), '') = ''
                   OR decided_at NOT BETWEEN requested_at AND statement_timestamp()))) AS invalid_requests,
           -- IAM review thresholds: 30 x 24h lifetime and 90 x 24h after
           -- closure. Console pending rows do not establish Platform state
           -- or closure time, even when older than both windows combined.
           count(*) FILTER (WHERE status = 'pending' AND requested_at <= statement_timestamp() - interval '720 hours') AS pending_30d,
           count(*) FILTER (WHERE message <> '') AS retained_messages,
           count(*) FILTER (WHERE message <> '' AND decided_at <= statement_timestamp() - interval '2160 hours') AS decided_messages_90d,
           count(*) FILTER (WHERE message <> '' AND status = 'pending' AND requested_at <= statement_timestamp() - interval '2880 hours') AS pending_messages_120d
    FROM app_access_requests
    GROUP BY app_id
), coverage AS (
    -- Include drafts, apps with no history, and any unparented history. A
    -- frozen writer or a plausible-looking 013 marker alone is insufficient.
    SELECT a.id, a.application_iam AS state, a.stack_id IS NULL AS unbound, h.*,
           (a.application_iam = 'platform' AND btrim(a.id) <> ''
            AND btrim(a.stack_id) <> '' AND btrim(a.app_name) <> ''
            AND EXISTS (SELECT FROM app_owners o WHERE o.app_id = a.id AND btrim(o.person_id) <> '')
            AND (a.application_id = a.application_iam_target->>'app'
                 OR (a.application_id IS NULL AND a.management_group_id IS NOT NULL))
            AND a.application_iam_target->>'consoleAppId' = a.id
            AND a.application_iam_target->>'project' = (SELECT project FROM source)
            AND jsonb_typeof(a.application_iam_target->'acceptRequests') = 'boolean'
            AND NOT EXISTS (
                SELECT FROM unnest(ARRAY[
                    a.application_iam_target->'app', a.application_iam_target->'sourceUid',
                    a.application_iam_target->'stackUid', a.application_iam_target->'origin',
                    a.application_iam_target#>'{target,trustDomain}', a.application_iam_target#>'{target,organizationUid}',
                    a.application_iam_target#>'{target,projectUid}', a.application_iam_target#>'{target,applicationUid}',
                    a.application_iam_target#>'{target,accessUid}'
                ]) AS fields(v)
                WHERE jsonb_typeof(v) IS DISTINCT FROM 'string' OR btrim(v#>>'{}') = ''
            )
            AND e.plan @> a.application_iam_target
            AND e.plan @> jsonb_build_object('state', 'platform', 'digest', a.application_iam_plan,
                'requests', COALESCE(h.requests, 0), 'pending', COALESCE(h.pending, 0),
                'approved', COALESCE(h.approved, 0), 'declined', COALESCE(h.declined, 0))
            AND COALESCE(h.invalid_requests, 0) = 0) IS TRUE AS matched
    FROM apps a FULL JOIN history h ON h.app_id = a.id
    LEFT JOIN expected e ON e.plan->>'consoleAppId' = a.id AND e.app_copies = 1 AND e.target_copies = 1
), live AS (
    SELECT (SELECT count(*) FROM expected) AS expected_apps, count(id) AS apps,
           count(id) FILTER (WHERE unbound) AS unbound_apps,
           count(*) FILTER (WHERE state = '') AS legacy_apps,
           count(*) FILTER (WHERE state = 'frozen') AS frozen_apps,
           count(*) FILTER (WHERE state = 'platform') AS platform_apps,
           count(*) FILTER (WHERE matched) AS matched_platform_apps,
           COALESCE(sum(requests), 0) AS requests,
           COALESCE(sum(approved), 0) AS approved,
           COALESCE(sum(declined), 0) AS declined,
           COALESCE(sum(pending) FILTER (WHERE state = ''), 0) AS legacy_pending,
           COALESCE(sum(pending) FILTER (WHERE state = 'frozen'), 0) AS frozen_pending,
           COALESCE(sum(pending) FILTER (WHERE state = 'platform'), 0) AS platform_snapshot_pending,
           COALESCE(sum(requests) FILTER (WHERE NOT matched), 0) AS unaccounted_requests,
           COALESCE(sum(invalid_requests), 0) AS invalid_requests,
           COALESCE(sum(pending_30d), 0) AS pending_30d,
           COALESCE(sum(retained_messages), 0) AS retained_messages,
           COALESCE(sum(decided_messages_90d), 0) AS decided_messages_90d,
           COALESCE(sum(pending_messages_120d), 0) AS pending_messages_120d
    FROM coverage
), archive AS (
    -- 013 preserves decisions and cancellations outside the app cascade.
    SELECT count(DISTINCT app_id) AS archived_apps,
           count(*) FILTER (WHERE outcome = 'approved') AS archived_approved,
           count(*) FILTER (WHERE outcome = 'declined') AS archived_declined,
           count(*) FILTER (WHERE outcome = 'cancelled') AS archived_cancelled,
           count(*) FILTER (WHERE btrim(request_id) = '' OR btrim(app_id) = '' OR btrim(requester_id) = ''
               OR NOT isfinite(requested_at) OR decided_at NOT BETWEEN requested_at AND statement_timestamp()
               OR (outcome = 'cancelled' AND decided_by IS NOT NULL)
               OR (outcome <> 'cancelled' AND COALESCE(btrim(decided_by), '') = '')
               OR EXISTS (SELECT FROM app_access_requests r WHERE r.id = d.request_id)) AS archive_anomalies
    FROM retired_app_access_decisions d
)
SELECT to_jsonb(live) || to_jsonb(archive) || jsonb_build_object('console_snapshot_matches_plans',
           apps > 0 AND expected_apps = apps AND matched_platform_apps = apps
           AND unaccounted_requests = 0 AND archive_anomalies = 0) AS retirement_inventory
FROM live CROSS JOIN archive;
