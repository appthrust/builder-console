package store

import (
	"context"
	"database/sql"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/appthrust/appserver-go/appserver/contract/directory"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/google/uuid"
	"github.com/lib/pq"
	"github.com/stretchr/testify/require"
)

func TestCustodyOwnerTransport(t *testing.T) {
	const project = "tenant"
	dsn := "postgresql://app:" + strings.Repeat("a", 64) + "@builder-console-database-rw.tenant.svc:5432/app?sslmode=verify-full&sslrootcert=%2Ftrust%2Fca.crt"
	const primary, replica = "10.1.0.8", "10.1.0.9"
	ids := [2]uuid.UUID{uuid.New(), uuid.New()}
	configs, err := custodyConfigs(dsn, project, primary, replica)
	require.NoError(t, err)
	for i, cfg := range configs {
		require.Equal(t, [2]string{primary, replica}[i], cfg.Hostaddr.String())
		require.Equal(t, [2]string{"builder-console-database-rw.tenant.svc", "builder-console-database-ro.tenant.svc"}[i], cfg.Host)
		require.Equal(t, pq.SSLModeVerifyFull, cfg.SSLMode)
		require.Empty(t, cfg.Multi)
	}
	for _, invalid := range [][2]string{
		{"", replica}, {primary, ""}, {primary, primary}, {primary, "127.0.0.1"}, {"8.8.8.8", replica},
		{primary, "::ffff:10.1.0.9"}, {"10.1.0.8:5432", replica}, {primary, "10.1.0.9,10.1.0.10"},
	} {
		receipt, err := SeparateSourceCustody(t.Context(), dsn, project, invalid[0], invalid[1], ids)
		require.ErrorIs(t, err, errCustodyOwner)
		require.Empty(t, receipt)
	}
	for _, invalid := range []string{
		strings.Replace(dsn, "verify-full", "require", 1),
		strings.Replace(dsn, "trust", "tmp", 1),
		strings.Replace(dsn, ".tenant.", ".other.", 1),
		strings.Replace(dsn, "-rw.", "-ro.", 1),
		strings.Replace(dsn, "/app?", "/other?", 1),
		strings.Replace(dsn, "app:", "console_web:", 1),
		dsn + "&sslmode=disable", dsn + "&hostaddr=127.0.0.1", dsn + "&options=-crole%3Dpostgres",
	} {
		receipt, err := SeparateSourceCustody(t.Context(), invalid, project, primary, replica, ids)
		require.ErrorIs(t, err, errCustodyOwner)
		require.Empty(t, receipt)
		require.NotContains(t, err.Error(), strings.Repeat("a", 64))
	}
}

// Only the disposable fixture administrator creates roles and a database. The
// owner, the old owner session and every consumer connect as actual logins.
// Never adopt a pre-existing cluster-wide role, even on the test server.
func TestSeparateSourceCustodyRoles(t *testing.T) {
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
	ctx := t.Context()
	open := func(u url.URL) *sql.DB {
		t.Helper()
		db, err := sql.Open("postgres", u.String())
		require.NoError(t, err)
		t.Cleanup(func() { _ = db.Close() })
		require.NoError(t, db.PingContext(ctx))
		return db
	}
	exec := func(db *sql.DB, query string, args ...any) {
		t.Helper()
		_, err := db.ExecContext(ctx, query, args...)
		require.NoError(t, err, query)
	}
	denied := func(db *sql.DB, query string) {
		t.Helper()
		_, err := db.ExecContext(ctx, query)
		var pg *pq.Error
		require.ErrorAs(t, err, &pg, query)
		require.Equal(t, "42501", string(pg.Code), query)
	}
	admin := open(*base)
	name := "custody_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	owner := pq.QuoteIdentifier(name)
	// Multiple statements in one simple query roll back together on collision.
	exec(admin, `CREATE ROLE `+owner+` LOGIN;
		CREATE ROLE console_web LOGIN NOINHERIT;
		CREATE ROLE console_hold LOGIN NOINHERIT;
		CREATE ROLE console_history LOGIN NOINHERIT;
		CREATE ROLE appthrust_postgrest NOLOGIN;
		CREATE ROLE appthrust_postgrest_editor NOLOGIN`)
	t.Cleanup(func() {
		_, err := admin.ExecContext(context.Background(), `DROP ROLE console_web, console_hold, console_history, appthrust_postgrest, appthrust_postgrest_editor, `+owner)
		require.NoError(t, err)
	})
	exec(admin, `CREATE DATABASE `+owner+` OWNER `+owner)
	t.Cleanup(func() {
		_, err := admin.ExecContext(context.Background(), `DROP DATABASE `+owner)
		require.NoError(t, err)
	})
	login := func(role string) url.URL {
		u := *base
		u.User, u.Path = url.User(role), "/"+name
		return u
	}
	ownerURL := login(name)
	old, err := Open(ctx, ownerURL.String())
	require.NoError(t, err)
	t.Cleanup(func() { _ = old.Close() })
	// The local fixture has one Unix-socket endpoint, not a CNPG pair.
	// Run the same primary transaction directly, never bypass a production pin.
	installLocal := func(db *sql.DB) error {
		tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
		if err != nil {
			return err
		}
		defer tx.Rollback()
		issuer, err := prepareCustody(ctx, tx, "project", false)
		if err != nil {
			return err
		}
		if err := installCustody(ctx, tx, "project", issuer); err != nil {
			return err
		}
		if err := exclusiveCustodyOwner(ctx, tx); err != nil {
			return err
		}
		return tx.Commit()
	}
	install := func() error {
		db, err := sql.Open("postgres", ownerURL.String())
		require.NoError(t, err)
		defer db.Close()
		return installLocal(db)
	}
	require.Error(t, install(), "no source marker")
	require.NoError(t, old.RecordAccessSource(ctx, "other", "https://id.test"))
	require.Error(t, install(), "foreign Project")
	prior := open(ownerURL)
	exec(prior, `UPDATE console_migrations SET result=jsonb_build_object('project','project','issuer',repeat('x',513))`)
	require.Error(t, install(), "oversized issuer")
	exec(prior, `UPDATE console_migrations SET result='{"project":"project","issuer":"https://id.test"}'`)
	exec(admin, `GRANT `+owner+` TO console_web WITH INHERIT FALSE, SET TRUE`)
	require.Error(t, install(), "SET ROLE authority")
	exec(admin, `REVOKE `+owner+` FROM console_web`)
	foreignURL := *base
	foreignURL.Path = "/" + name
	foreign := open(foreignURL)
	exec(foreign, `CREATE TABLE public.unrelated (value text)`)
	require.Error(t, install(), "foreign schema object")
	exec(foreign, `DROP TABLE public.unrelated`)
	require.Error(t, installLocal(foreign), "administrator must not install")
	_, err = custodyPair(ctx, prior, prior, "10.1.0.8", "10.1.0.9")
	require.Error(t, err, "a local primary cannot substitute for either pinned endpoint")
	busy, err := prior.BeginTx(ctx, nil)
	require.NoError(t, err)
	defer busy.Rollback()
	_, err = busy.ExecContext(ctx, `SELECT pg_advisory_xact_lock(170106,2)`)
	require.NoError(t, err)
	require.Error(t, install(), "a second installer must not drain the first")
	require.NoError(t, busy.Commit())
	var absent bool
	require.NoError(t, prior.QueryRowContext(ctx, `SELECT to_regclass('console_access_holds') IS NULL`).Scan(&absent))
	require.True(t, absent)
	otherURL := *base
	otherURL.User = url.User(name)
	other := open(otherURL)
	backend := func(db *sql.DB) int {
		t.Helper()
		var pid int
		require.NoError(t, db.QueryRowContext(ctx, `SELECT pg_backend_pid()`).Scan(&pid))
		return pid
	}
	priorPID, foreignPID, otherPID := backend(prior), backend(foreign), backend(other)
	exec(prior, `GRANT SELECT ON apps TO appthrust_postgrest;
		GRANT INSERT, UPDATE, DELETE ON apps TO appthrust_postgrest_editor;
		ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO appthrust_postgrest`)
	// Even an old writer holding pgstore's advisory lock must be drainable.
	stale, err := prior.BeginTx(ctx, nil)
	require.NoError(t, err)
	defer stale.Rollback()
	_, err = stale.ExecContext(ctx, `SELECT pg_advisory_xact_lock(170106,1)`)
	require.NoError(t, err)
	require.NoError(t, install(), "legitimate empty catalog")
	require.Error(t, stale.Commit())
	var drained bool
	require.NoError(t, foreign.QueryRowContext(ctx, `SELECT NOT EXISTS (SELECT FROM pg_stat_activity WHERE pid=$1)`, priorPID).Scan(&drained))
	require.True(t, drained)
	require.Equal(t, foreignPID, backend(foreign))
	require.Equal(t, otherPID, backend(other))
	var broker bool
	require.NoError(t, foreign.QueryRowContext(ctx, `SELECT has_table_privilege('appthrust_postgrest','apps','SELECT')
		OR has_table_privilege('appthrust_postgrest_editor','apps','INSERT,UPDATE,DELETE')
		OR has_table_privilege('appthrust_postgrest','console_access_holds','SELECT')`).Scan(&broker))
	require.False(t, broker)
	for _, role := range []string{name, "console_hold", "console_history"} {
		u := login(role)
		_, err := Open(ctx, u.String())
		require.Error(t, err, "non-serving role %s", role)
	}
	webURL := login("console_web")
	web, err := Open(ctx, webURL.String())
	require.NoError(t, err)
	t.Cleanup(func() { _ = web.Close() })
	require.NoError(t, web.RecordAccessSource(ctx, "project", "https://id.test"))
	require.NoError(t, web.Do(ctx, true, func(tx *Tx) error {
		directoryResult := directory.ImportResult{Conflicts: []directory.ImportConflict{}}
		if err := tx.SaveDirectoryMigration(directoryResult); err != nil {
			return err
		}
		if err := tx.SaveDirectoryMigration(directoryResult); err != nil {
			return err
		}
		appName := "inventory"
		app := domain.App{ID: "legacy", Slug: "stock", DisplayName: "Stock", AppName: &appName, CreatedBy: domain.Person{ID: "owner"}}
		if err := tx.CreateApp(app); err != nil {
			return err
		}
		if err := tx.Bind(app, "stack", appName, "app"); err != nil {
			return err
		}
		before, err := tx.App(app.ID)
		if err != nil {
			return err
		}
		after := before
		after.DisplayName = "Inventory"
		if err := tx.SaveApp(before, after); err != nil {
			return err
		}
		return tx.CreateAccessRequest(domain.AppAccessRequest{ID: "request", AppID: app.ID, Requester: domain.Person{ID: "requester"}, Status: domain.RequestPending, RequestedAt: time.Now()})
	}))
	serving, hold, history := open(webURL), open(login("console_hold")), open(login("console_history"))
	for _, db := range []*sql.DB{serving, hold, history} {
		for _, query := range []string{`SET ROLE ` + owner, `SET session_replication_role=replica`, `CREATE TABLE wrong(id int)`, `CREATE TEMP TABLE wrong(id int)`,
			`TRUNCATE apps`, `ALTER TABLE apps DISABLE TRIGGER ALL`, `SELECT * FROM console_access_holds`, `UPDATE apps SET application_iam_hold=NULL`,
			`DELETE FROM console_migrations`, `DELETE FROM console_schema_migrations`, `UPDATE people SET subject='other'`, `DELETE FROM retired_app_access_decisions`} {
			denied(db, query)
		}
	}
	for _, db := range []*sql.DB{hold, history} {
		denied(db, `UPDATE apps SET display_name='forged'`)
		denied(db, `DELETE FROM app_owners`)
		denied(db, `UPDATE app_access_requests SET message='forged'`)
	}
	for _, db := range []*sql.DB{serving, history} {
		denied(db, `SELECT console_revoke_access_hold('proof','{}','wrong')`)
		denied(db, `SET ROLE console_hold`)
	}
	denied(hold, `SELECT * FROM app_access_requests`)
	denied(hold, `SELECT * FROM apps`)
	denied(serving, `UPDATE apps SET application_iam='platform'`)
	denied(serving, `INSERT INTO retired_app_access_decisions(request_id) VALUES ('forged')`)
	denied(serving, `INSERT INTO apps(id,application_iam_target) VALUES ('forged','{}')`)
	denied(serving, `INSERT INTO console_migrations(name,result) VALUES ('application_iam_source','{}') ON CONFLICT(name) DO UPDATE SET result=EXCLUDED.result`)
	var marker, title string
	require.NoError(t, serving.QueryRowContext(ctx, `SELECT result->>'issuer' FROM console_migrations WHERE name='application_iam_source'`).Scan(&marker))
	require.Equal(t, "https://id.test", marker)
	require.NoError(t, serving.QueryRowContext(ctx, `SELECT display_name FROM apps WHERE id='legacy'`).Scan(&title))
	require.Equal(t, "Inventory", title)
	require.NoError(t, web.Do(ctx, true, func(tx *Tx) error {
		name := "retiring"
		if err := tx.CreateApp(domain.App{ID: name, Slug: name, DisplayName: name, AppName: &name, CreatedBy: domain.Person{ID: "owner"}}); err != nil {
			return err
		}
		if err := tx.CreateAccessRequest(domain.AppAccessRequest{ID: "retire", AppID: name, Requester: domain.Person{ID: "user"}, Status: domain.RequestPending, RequestedAt: time.Now()}); err != nil {
			return err
		}
		return tx.DeleteApp(name)
	}))
	var outcome string
	require.NoError(t, foreign.QueryRowContext(ctx, `SELECT outcome FROM retired_app_access_decisions WHERE request_id='retire'`).Scan(&outcome))
	require.Equal(t, "cancelled", outcome)
	testCustodyTransfer(t, web, hold, history, install)
	var trigger, handler string
	require.NoError(t, foreign.QueryRowContext(ctx, `SELECT pg_get_triggerdef(oid) FROM pg_trigger
		WHERE tgrelid='apps'::regclass AND tgname='console_access_hold_app'`).Scan(&trigger))
	require.NoError(t, foreign.QueryRowContext(ctx, `SELECT pg_get_functiondef('console_guard_access_writer()'::regprocedure)`).Scan(&handler))
	exec(foreign, `ALTER TABLE apps DISABLE TRIGGER console_access_hold_app`)
	require.Error(t, install(), "recovery cannot bless a disabled hold guard")
	exec(foreign, `DROP TRIGGER console_access_hold_app ON apps;
		CREATE TRIGGER console_access_hold_app BEFORE INSERT OR UPDATE OR DELETE ON apps
		FOR EACH ROW WHEN (false) EXECUTE FUNCTION console_guard_hold_app()`)
	require.Error(t, install(), "same name, events and handler but a false WHEN")
	exec(foreign, `DROP TRIGGER console_access_hold_app ON apps; `+trigger)
	restoring := open(ownerURL)
	exec(restoring, `CREATE FUNCTION console_guard_access_writer(text) RETURNS text LANGUAGE sql AS 'SELECT $1';
		REVOKE ALL ON FUNCTION console_guard_access_writer(text) FROM PUBLIC`)
	require.Error(t, install(), "unexpected overload even if private")
	exec(foreign, `DROP FUNCTION console_guard_access_writer(text);
		CREATE OR REPLACE FUNCTION console_guard_access_writer() RETURNS trigger LANGUAGE plpgsql
		SET search_path = pg_catalog, public, pg_temp AS $$ BEGIN RETURN NEW; END $$`)
	require.Error(t, install(), "handler body replaced under the same name and search path")
	exec(foreign, handler)
	require.NoError(t, install(), "restoring the exact definitions permits recovery")
	require.NoError(t, foreign.QueryRowContext(ctx, `SELECT to_regnamespace('console_custody_reference') IS NULL`).Scan(&absent))
	require.True(t, absent, "the reference schema must never be published")
}

func testCustodyTransfer(t *testing.T, web *Store, hold, history *sql.DB, install func() error) {
	t.Helper()
	ctx := t.Context()
	const target = `{"consoleAppID":"legacy","installationUID":"inst","sourceUID":"src","accessUID":"access",
		"organizationRef":{"name":"org","uid":"org"},"projectRef":{"name":"project","uid":"pj"},
		"applicationRef":{"name":"app","uid":"app"},"stackRef":{"name":"stack","uid":"stack"}}`
	const mapping = `{"consoleAppId":"legacy","project":"project","app":"app","stackUid":"stack","sourceUid":"src",
		"target":{"organizationUid":"org","projectUid":"pj","applicationUid":"app","accessUid":"access"}}`
	until := time.Now().UTC().Add(2 * time.Minute).Truncate(time.Second)
	begin := func(name string) {
		t.Helper()
		_, err := hold.ExecContext(ctx, `SELECT console_begin_access_hold($1,$2::jsonb,'inventory','owner','https://id.test',$3,false)`, name, target, until)
		require.NoError(t, err)
		_, err = hold.ExecContext(ctx, `SELECT console_pin_access_hold($1,$2::jsonb,'proof',false)`, name, target)
		require.NoError(t, err)
	}
	edit := func() error {
		return web.Do(ctx, true, func(tx *Tx) error { return tx.SaveOwners("legacy", []string{"owner"}) })
	}
	begin("cancel")
	require.Error(t, edit())
	_, err := hold.ExecContext(ctx, `SELECT console_pin_access_hold('cancel',$1::jsonb,'proof',true)`, target)
	require.NoError(t, err)
	_, err = hold.ExecContext(ctx, `SELECT console_revoke_access_hold('cancel',$1::jsonb,'proof')`, target)
	require.NoError(t, err)
	require.NoError(t, edit())
	begin("transfer")
	require.NoError(t, install(), "replay must preserve an existing hold")
	require.Error(t, edit())
	// The Platform transition locks only the app at READ COMMITTED, then
	// re-reads identity and request history before the three-column UPDATE.
	for _, transition := range [][2]string{{"", "frozen"}, {"frozen", "platform"}} {
		tx, err := history.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
		require.NoError(t, err)
		defer tx.Rollback()
		_, err = tx.ExecContext(ctx, `SELECT application_iam,COALESCE(application_iam_plan,''),application_iam_target IS NULL OR application_iam_target=$2::jsonb,
			COALESCE(stack_id,''),COALESCE(app_name,''),COALESCE(application_id,''),management_group_id IS NULL,share_scope,share_group_ids,share_extra_person_ids
			FROM apps WHERE id=$1 FOR UPDATE`, "legacy", mapping)
		require.NoError(t, err)
		_, err = tx.ExecContext(ctx, `SELECT result->>'project',result->>'issuer',NOT EXISTS(SELECT 1 FROM people) OR EXISTS(SELECT 1 FROM console_migrations
			WHERE name='directory_import' AND jsonb_array_length(result->'conflicts')=0),ARRAY(SELECT person_id FROM app_owners WHERE app_id='legacy' ORDER BY person_id)
			FROM console_migrations WHERE name='application_iam_source';
			SELECT id,requester_id,message,status,requested_at,decided_at,COALESCE(decided_by,'') FROM app_access_requests WHERE app_id='legacy' ORDER BY id;
			SELECT id,COALESCE(subject,'') FROM people WHERE id IN (SELECT requester_id FROM app_access_requests WHERE app_id='legacy' UNION SELECT decided_by FROM app_access_requests WHERE app_id='legacy')`)
		require.NoError(t, err)
		result, err := tx.ExecContext(ctx, `UPDATE apps SET application_iam=$2,application_iam_target=$3,application_iam_plan=$4 WHERE id=$1 AND application_iam=$5`,
			"legacy", transition[1], mapping, strings.Repeat("a", 64), transition[0])
		require.NoError(t, err)
		count, err := result.RowsAffected()
		require.NoError(t, err)
		require.EqualValues(t, 1, count)
		require.NoError(t, tx.Commit())
	}
	require.Error(t, edit())
	var state string
	require.NoError(t, history.QueryRowContext(ctx, `SELECT application_iam FROM apps WHERE id='legacy'`).Scan(&state))
	require.Equal(t, "platform", state)
}
