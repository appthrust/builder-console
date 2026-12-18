package store_test

import (
	"context"
	"database/sql"
	"net/url"
	"os"
	"strings"
	"testing"

	"github.com/appthrust/appserver-go/appserver/pgstore/testutil"
	"github.com/appthrust/builder-console/cmd/server/internal/store"
	"github.com/google/uuid"
	"github.com/lib/pq"
	"github.com/stretchr/testify/require"
)

func TestSourceCustodyServingRole(t *testing.T) {
	if os.Getenv("BUILDER_CONSOLE_TEST_ROLE_CREATION") != "1" {
		t.Skip("requires a disposable PostgreSQL with local trust and role creation")
	}
	ctx := t.Context()
	ordinary, dsn := testutil.Database(t, store.Open)
	parsed, err := url.Parse(dsn)
	require.NoError(t, err)
	require.True(t, strings.HasPrefix(parsed.Query().Get("host"), "/tmp/"))
	schema := pq.QuoteIdentifier(parsed.Query().Get("search_path"))
	admin, err := sql.Open("postgres", dsn)
	require.NoError(t, err)
	t.Cleanup(func() { _ = admin.Close() })
	var absent bool
	require.NoError(t, admin.QueryRowContext(ctx, `SELECT to_regclass('console_access_holds') IS NULL`).Scan(&absent))
	require.True(t, absent, "normal startup must not install privileged functions")
	require.NoError(t, ordinary.Close())
	owner, err := store.OpenForSourceCustody(ctx, dsn)
	require.NoError(t, err)
	require.NoError(t, owner.Close())
	_, err = store.Open(ctx, dsn)
	require.Error(t, err, "schema owner must not serve")
	name := "console_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	role := pq.QuoteIdentifier(name)
	_, err = admin.ExecContext(ctx, `CREATE ROLE `+role+` LOGIN`)
	require.NoError(t, err)
	t.Cleanup(func() {
		_, err := admin.ExecContext(context.Background(), `DROP OWNED BY `+role+`; DROP ROLE `+role)
		require.NoError(t, err)
	})
	_, err = admin.ExecContext(ctx, `GRANT USAGE ON SCHEMA `+schema+` TO `+role+`;
		GRANT SELECT ON console_schema_migrations,apps,app_owners,app_access_requests TO `+role+`;
		GRANT UPDATE(display_name) ON apps TO `+role+`;
		INSERT INTO apps(id,slug,app_name,display_name,share_scope,created_by) VALUES ('test','test','test','Stock','private','owner')`)
	require.NoError(t, err)
	parsed.User = url.User(name)
	serving, err := store.Open(ctx, parsed.String())
	require.NoError(t, err)
	require.NoError(t, serving.Do(ctx, true, func(tx *store.Tx) error {
		return tx.Exec(`UPDATE apps SET display_name='Inventory' WHERE id='test'`)
	}))
	require.Error(t, serving.Do(ctx, true, func(tx *store.Tx) error {
		return tx.Exec(`UPDATE apps SET application_iam_hold=NULL WHERE id='test'`)
	}))
	require.NoError(t, serving.Close())
	custodian := pq.QuoteIdentifier(name + "_custodian")
	_, err = admin.ExecContext(ctx, `CREATE ROLE `+custodian+` NOLOGIN;
		GRANT EXECUTE ON FUNCTION console_revoke_access_hold(text,jsonb,text) TO `+custodian+`;
		GRANT `+custodian+` TO `+role+` WITH INHERIT FALSE, SET TRUE`)
	require.NoError(t, err)
	t.Cleanup(func() {
		_, err := admin.ExecContext(context.Background(), `DROP OWNED BY `+custodian+`; DROP ROLE `+custodian)
		require.NoError(t, err)
	})
	_, err = store.Open(ctx, parsed.String())
	require.Error(t, err, "serving must not be able to assume custody")
	_, err = admin.ExecContext(ctx, `REVOKE `+custodian+` FROM `+role)
	require.NoError(t, err)
	for _, privilege := range []string{
		`EXECUTE ON FUNCTION console_revoke_access_hold(text,jsonb,text)`,
		`UPDATE(application_iam_target) ON apps`,
		`CREATE ON SCHEMA ` + schema,
		`DELETE ON console_access_holds`,
	} {
		_, err = admin.ExecContext(ctx, `GRANT `+privilege+` TO `+role)
		require.NoError(t, err)
		_, err = store.Open(ctx, parsed.String())
		require.Error(t, err, privilege)
		_, err = admin.ExecContext(ctx, `REVOKE `+privilege+` FROM `+role)
		require.NoError(t, err)
	}
}
