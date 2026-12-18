package store

import (
	"context"
	"database/sql"
	"net/url"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/lib/pq"
	"github.com/stretchr/testify/require"
)

// Construct the reference only on a disposable PG17 local trust socket. An
// existing login must fail the entire CREATE group rather than be adopted.
func newCustodyCatalogReference(t *testing.T) (owner, admin *sql.DB) {
	t.Helper()
	if os.Getenv("BUILDER_CONSOLE_TEST_ROLE_CREATION") != "1" {
		t.Skip("requires a disposable PostgreSQL 17 instance with local trust, role and database creation")
	}
	dsn := os.Getenv("BUILTIN_APPSERVER_TEST_DATABASE_URL")
	if dsn == "" {
		dsn = os.Getenv("BUILDER_CONSOLE_TEST_DATABASE_URL")
	}
	base, err := url.Parse(dsn)
	require.NoError(t, err)
	require.True(t, strings.HasPrefix(base.Query().Get("host"), "/tmp/"))
	open := func(u url.URL) *sql.DB {
		t.Helper()
		db, err := sql.Open("postgres", u.String())
		require.NoError(t, err)
		t.Cleanup(func() { _ = db.Close() })
		return db
	}
	ctx := t.Context()
	cluster := open(*base)
	name := "catalog_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	quoted := pq.QuoteIdentifier(name)
	_, err = cluster.ExecContext(ctx, `CREATE ROLE `+quoted+` LOGIN;
		CREATE ROLE console_history LOGIN NOINHERIT;
		CREATE ROLE console_hold LOGIN NOINHERIT;
		CREATE ROLE console_web LOGIN NOINHERIT;
		CREATE ROLE appthrust_postgrest NOLOGIN;
		CREATE ROLE appthrust_postgrest_editor NOLOGIN;
		CREATE ROLE appthrust_postgrest_authenticator LOGIN`)
	require.NoError(t, err)
	t.Cleanup(func() {
		_, err := cluster.ExecContext(context.Background(), `DROP ROLE console_web, console_history, console_hold,
			appthrust_postgrest, appthrust_postgrest_editor, appthrust_postgrest_authenticator, `+quoted)
		require.NoError(t, err)
	})
	_, err = cluster.ExecContext(ctx, `CREATE DATABASE `+quoted+` OWNER `+quoted+` TEMPLATE template0`)
	require.NoError(t, err)
	t.Cleanup(func() {
		_, err := cluster.ExecContext(context.Background(), `DROP DATABASE `+quoted)
		require.NoError(t, err)
	})
	base.Path = "/" + name
	admin = open(*base)
	base.User = url.User(name)
	store, err := OpenForSourceCustody(ctx, base.String())
	require.NoError(t, err)
	require.NoError(t, store.Close())
	owner = open(*base)
	_, err = owner.ExecContext(ctx, `SET LOCAL search_path = public, pg_temp;`+custodyGrants)
	require.NoError(t, err)
	return owner, admin
}

// Run TestCustodyCatalogReference with -count=1 -v on a clean disposable
// PG17 fixture to reproduce the embedded pin from the migrations and grants.
func TestCustodyCatalogReference(t *testing.T) {
	owner, admin := newCustodyCatalogReference(t)
	ctx := t.Context()
	verify := func() error {
		tx, err := owner.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return err
		}
		defer tx.Rollback()
		return verifyCustodyCatalog(ctx, tx)
	}
	tx, err := owner.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	require.NoError(t, err)
	defer tx.Rollback()
	digest, err := custodyCatalogHash(ctx, tx)
	require.NoError(t, err)
	t.Logf("PG17 custody catalog SHA-256: %s", digest)
	require.Equal(t, custodyCatalogDigest, digest)
	require.NoError(t, verifyCustodyCatalog(ctx, tx))
	var path string
	require.NoError(t, tx.QueryRowContext(ctx, `SHOW search_path`).Scan(&path))
	require.Equal(t, "pg_catalog, pg_temp", path)
	require.NoError(t, tx.Commit())

	// The provider's bootstrap grants don't convey Console data. They must
	// neither change the reference nor hide a subsequent object privilege.
	var database, function, trigger string
	require.NoError(t, owner.QueryRowContext(ctx, `SELECT quote_ident(current_database()),
		pg_get_functiondef('console_guard_access_writer()'::regprocedure), pg_get_triggerdef(oid)
		FROM pg_trigger WHERE tgrelid='apps'::regclass AND tgname='console_access_hold_app'`).Scan(&database, &function, &trigger))
	_, err = admin.ExecContext(ctx, `GRANT CONNECT ON DATABASE `+database+` TO appthrust_postgrest, appthrust_postgrest_editor;
		GRANT USAGE ON SCHEMA public TO appthrust_postgrest, appthrust_postgrest_editor`)
	require.NoError(t, err)
	require.NoError(t, verify())

	for _, tc := range []struct{ name, change, restore string }{
		{"missing migration", `DELETE FROM console_schema_migrations WHERE version='006_directory_ids.sql'`,
			`INSERT INTO console_schema_migrations(version) VALUES ('006_directory_ids.sql')`},
		{"extra migration", `INSERT INTO console_schema_migrations(version) VALUES ('015_unreviewed.sql')`,
			`DELETE FROM console_schema_migrations WHERE version='015_unreviewed.sql'`},
		{"missing principal", `ALTER ROLE console_history RENAME TO missing_history`, `ALTER ROLE missing_history RENAME TO console_history`},
		{"foreign principal", `CREATE ROLE console_other NOLOGIN`, `DROP ROLE console_other`},
		{"temporary objects", `GRANT TEMP ON DATABASE ` + database + ` TO console_hold`, `REVOKE TEMP ON DATABASE ` + database + ` FROM console_hold`},
		{"schema grant", `REVOKE USAGE ON SCHEMA public FROM console_web`, `GRANT USAGE ON SCHEMA public TO console_web`},
		{"membership", `GRANT console_web TO appthrust_postgrest`, `REVOKE console_web FROM appthrust_postgrest`},
		{"implicit reader", `GRANT pg_read_all_data TO appthrust_postgrest`, `REVOKE pg_read_all_data FROM appthrust_postgrest`},
		{"role override", `ALTER ROLE console_hold SET search_path=public`, `ALTER ROLE console_hold RESET search_path`},
		{"missing reader", `REVOKE SELECT ON app_owners FROM console_history`, `GRANT SELECT ON app_owners TO console_history`},
		{"unexpected broker", `GRANT SELECT ON apps TO appthrust_postgrest`, `REVOKE SELECT ON apps FROM appthrust_postgrest`},
		{"grant option", `GRANT SELECT ON groups TO console_web WITH GRANT OPTION`, `REVOKE GRANT OPTION FOR SELECT ON groups FROM console_web`},
		{"column writer", `GRANT UPDATE (application_iam_hold) ON apps TO console_web`, `REVOKE UPDATE (application_iam_hold) ON apps FROM console_web`},
		{"public execute", `GRANT EXECUTE ON FUNCTION console_guard_access_app() TO PUBLIC`, `REVOKE EXECUTE ON FUNCTION console_guard_access_app() FROM PUBLIC`},
		{"definer", `ALTER FUNCTION console_guard_access_app() SECURITY INVOKER`, `ALTER FUNCTION console_guard_access_app() SECURITY DEFINER`},
		{"function path", `ALTER FUNCTION console_guard_hold_source() SET search_path=public`, `ALTER FUNCTION console_guard_hold_source() SET search_path=pg_catalog, public, pg_temp`},
		{"replaced body", `CREATE OR REPLACE FUNCTION console_guard_access_writer() RETURNS trigger LANGUAGE plpgsql
			SET search_path=pg_catalog, public, pg_temp AS $$ BEGIN RETURN NEW; END $$`, function},
		{"disabled guard", `ALTER TABLE apps DISABLE TRIGGER console_access_hold_app`, `ALTER TABLE apps ENABLE TRIGGER console_access_hold_app`},
		{"guard predicate", `DROP TRIGGER console_access_hold_app ON apps;
			CREATE TRIGGER console_access_hold_app BEFORE INSERT OR UPDATE OR DELETE ON apps
			FOR EACH ROW WHEN (false) EXECUTE FUNCTION console_guard_hold_app()`, `DROP TRIGGER console_access_hold_app ON apps; ` + trigger},
		{"marker uniqueness", `ALTER TABLE console_migrations DROP CONSTRAINT console_migrations_pkey`, `ALTER TABLE console_migrations ADD PRIMARY KEY (name)`},
		{"row security", `ALTER TABLE console_migrations DISABLE ROW LEVEL SECURITY`, `ALTER TABLE console_migrations ENABLE ROW LEVEL SECURITY`},
		{"policy", `ALTER POLICY console_directory_update ON console_migrations USING (true)`, `ALTER POLICY console_directory_update ON console_migrations USING (name='directory_import')`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := admin.ExecContext(ctx, tc.change)
			require.NoError(t, err)
			t.Cleanup(func() {
				_, err := admin.ExecContext(ctx, tc.restore)
				require.NoError(t, err)
				require.NoError(t, verify())
			})
			require.ErrorIs(t, verify(), errCustodyCatalog)
		})
	}
}
