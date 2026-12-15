package store_test

import (
	_ "embed"
	"encoding/json"
	"strings"
	"testing"

	"github.com/appthrust/appserver-go/appserver/pgstore/testutil"
	"github.com/appthrust/builder-console/cmd/server/internal/store"
	"github.com/stretchr/testify/require"
)

//go:embed testdata/retirement_inventory.sql
var retirementInventorySQL string

func TestRetirementInventory(t *testing.T) {
	db, _ := testutil.Database(t, store.Open)
	ctx := t.Context()
	write := func(query string, args ...any) {
		t.Helper()
		require.NoError(t, db.Do(ctx, true, func(tx *store.Tx) error { return tx.Exec(query, args...) }))
	}
	inventory := func(plans string) map[string]any {
		t.Helper()
		var row []byte
		require.NoError(t, db.Do(ctx, false, func(tx *store.Tx) error {
			if plans != "" {
				if _, err := tx.SQL.ExecContext(ctx, `SELECT set_config('builder_console.iam_retirement_plans',$1,true)`, plans); err != nil {
					return err
				}
			}
			return tx.SQL.QueryRowContext(ctx, retirementInventorySQL).Scan(&row)
		}))
		var got map[string]any
		require.NoError(t, json.Unmarshal(row, &got))
		return got
	}
	const mapping = `"consoleAppId":"desk","project":"sales","app":"desk-app","stackUid":"stack-uid",
		"sourceUid":"directory-uid","origin":"https://desk.example.test","acceptRequests":true,
		"target":{"trustDomain":"test","organizationUid":"org-uid","projectUid":"project-uid",
		"applicationUid":"app-uid","accessUid":"access-uid"}`
	digest := strings.Repeat("a", 64)
	plan := `{` + mapping + `,"state":"platform","digest":"` + digest + `","requests":4,"approved":1,"declined":1,"pending":2}`
	plans := `[` + plan + `]`
	require.Equal(t, false, inventory("[]")["console_snapshot_matches_plans"])
	require.Equal(t, false, inventory(plans)["console_snapshot_matches_plans"])

	// 006: Directory references have no local people rows. The archived app
	// has no live parent, and its cancelled request was never an approval.
	write(`INSERT INTO apps(id,slug,group_id,management_group_id,display_name,created_by,share_scope)
		VALUES ('desk','desk','sales','sales','Private title','owner','private');
		INSERT INTO app_owners VALUES ('desk','owner');
		INSERT INTO app_access_requests(id,app_id,requester_id,message,status,requested_at,decided_at,decided_by) VALUES
		('old','desk','alice','private text','approved',now()-interval '101 days',now()-interval '100 days','owner'),
		('recent','desk','bob','','declined',now()-interval '2 days',now()-interval '1 day','owner'),
		('expired','desk','alice','old reason','pending',now()-interval '121 days',NULL,NULL),
		('new','desk','bob','new reason','pending',now(),NULL,NULL);
		INSERT INTO retired_app_access_decisions VALUES
		('prior','retired','carol',now(),'approved',now(),'manager'),
		('rejected','retired','dave',now(),'declined',now(),'manager'),
		('cancelled','retired','eve',now(),'cancelled',now(),NULL)`)
	legacy := inventory(plans)
	require.Equal(t, 1.0, legacy["unbound_apps"])
	require.Equal(t, 1.0, legacy["legacy_apps"])
	require.Equal(t, 2.0, legacy["legacy_pending"])
	require.Equal(t, 4.0, legacy["unaccounted_requests"])
	require.Equal(t, false, legacy["console_snapshot_matches_plans"])

	// A group app may rely on the migration mapping for application_id.
	write(`UPDATE apps SET stack_id='stack',app_name='desk' WHERE id='desk'`)
	write(`UPDATE apps SET application_iam='frozen',application_iam_target=$1,application_iam_plan=$2 WHERE id='desk'`, `{`+mapping+`}`, digest)
	frozen := inventory(plans)
	require.Equal(t, 1.0, frozen["frozen_apps"])
	require.Equal(t, 0.0, frozen["legacy_pending"])
	require.Equal(t, 2.0, frozen["frozen_pending"])
	require.Equal(t, 4.0, frozen["unaccounted_requests"])
	require.Equal(t, false, frozen["console_snapshot_matches_plans"])
	write(`UPDATE apps SET application_iam='platform' WHERE id='desk'`)
	require.Equal(t, false, inventory(plans)["console_snapshot_matches_plans"], "missing source pin")
	require.NoError(t, db.RecordAccessSource(ctx, "sales", "https://issuer.example.test"))

	// An exact aggregate also rules out returning free text, original IDs,
	// actors, target mappings, digests or individual decision timestamps.
	require.Equal(t, map[string]any{
		"expected_apps": 1.0, "apps": 1.0, "unbound_apps": 0.0, "legacy_apps": 0.0,
		"frozen_apps": 0.0, "platform_apps": 1.0, "matched_platform_apps": 1.0,
		"requests": 4.0, "approved": 1.0, "declined": 1.0, "legacy_pending": 0.0,
		"frozen_pending": 0.0, "platform_snapshot_pending": 2.0, "unaccounted_requests": 0.0,
		"invalid_requests": 0.0, "pending_30d": 1.0, "retained_messages": 3.0,
		"decided_messages_90d": 1.0, "pending_messages_120d": 1.0,
		"archived_apps": 1.0, "archived_approved": 1.0, "archived_declined": 1.0,
		"archived_cancelled": 1.0, "archive_anomalies": 0.0, "console_snapshot_matches_plans": true,
	}, inventory(plans))

	for name, input := range map[string]string{
		"no scope":       "",
		"duplicate":      `[` + plan + `,` + plan + `]`,
		"replacement":    strings.Replace(plans, "app-uid", "new-uid", 1),
		"not activated":  strings.Replace(plans, `"state":"platform"`, `"state":"frozen"`, 1),
		"different plan": strings.Replace(plans, digest, strings.Repeat("b", 64), 1),
		"wrong outcomes": strings.Replace(plans, `"approved":1,"declined":1`, `"approved":0,"declined":2`, 1),
	} {
		got := inventory(input)
		require.Equal(t, false, got["console_snapshot_matches_plans"], name)
		require.Equal(t, 4.0, got["unaccounted_requests"], name)
	}
	// A missing app must block a match even when every visible row matches.
	missing := strings.NewReplacer(`"desk"`, `"missing"`, "app-uid", "missing-uid", digest, strings.Repeat("c", 64)).Replace(plan)
	partial := inventory(`[` + plan + `,` + missing + `]`)
	require.Equal(t, 1.0, partial["matched_platform_apps"])
	require.Equal(t, 2.0, partial["expected_apps"])
	require.Equal(t, false, partial["console_snapshot_matches_plans"])

	// 002 and 013 allow a missing decider. Neither a broken receipt nor an
	// unexpected app with no requests should disappear from the inventory.
	write(`INSERT INTO retired_app_access_decisions VALUES ('incomplete','retired','eve',now(),'declined',now(),NULL)`)
	broken := inventory(plans)
	require.Equal(t, 1.0, broken["archive_anomalies"])
	require.Equal(t, false, broken["console_snapshot_matches_plans"])
	write(`INSERT INTO apps(id,slug,display_name,created_by,share_scope) VALUES ('extra','extra','Extra','owner','private')`)
	incomplete := inventory(plans)
	require.Equal(t, 2.0, incomplete["apps"])
	require.Equal(t, 1.0, incomplete["legacy_apps"])
	require.Equal(t, false, incomplete["console_snapshot_matches_plans"])
	write(`INSERT INTO app_access_requests(id,app_id,requester_id,status,decided_at) VALUES ('bad','extra','alice','approved',now())`)
	invalid := inventory(plans)
	require.Equal(t, 1.0, invalid["invalid_requests"])
	require.Equal(t, 1.0, invalid["unaccounted_requests"])
}
