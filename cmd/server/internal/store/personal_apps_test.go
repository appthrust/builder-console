package store

import (
	"context"
	"database/sql"
	"io/fs"
	"testing"
	"testing/fstest"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/appserver-go/appserver/pgstore"
	"github.com/appthrust/appserver-go/appserver/pgstore/testutil"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/stretchr/testify/require"
)

func TestPersonalMigrationPreservesGroupAuthorityAndRedirects(t *testing.T) {
	previous := fstest.MapFS{}
	entries, err := fs.ReadDir(migrations, "migrations")
	require.NoError(t, err)
	for _, entry := range entries {
		if entry.Name() >= "011_" {
			continue
		}
		name := "migrations/" + entry.Name()
		raw, err := migrations.ReadFile(name)
		require.NoError(t, err)
		previous[name] = &fstest.MapFile{Data: raw}
	}
	old, dsn := testutil.Database(t, func(ctx context.Context, dsn string) (*pgstore.Store, error) {
		return pgstore.Open(ctx, dsn, previous, "console_schema_migrations")
	})
	require.NoError(t, old.Do(t.Context(), true, func(tx *pgstore.Tx) error {
		return tx.Exec(`INSERT INTO apps(id,group_id,slug,display_name,created_by,share_scope)
			VALUES('legacy','sales','desk','Desk','author','private');
			INSERT INTO app_owners(app_id,person_id) VALUES('legacy','author');
			INSERT INTO redirects(old_path,kind,id) VALUES('sales/previous','app','legacy')`)
	}))
	db, err := Open(t.Context(), dsn)
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	groups := []domain.Group{{ID: "sales", Path: "sales", Name: "Sales"}, {ID: "ops", Path: "operations", Name: "Operations"}}
	require.NoError(t, db.Do(t.Context(), true, func(tx *Tx) error {
		tx.DirectoryGroups = groups
		app, err := tx.AppByPath("sales/desk")
		require.NoError(t, err)
		require.Equal(t, "sales/desk", app.CanonicalPath)
		require.Equal(t, "sales", app.ManagementGroupID)
		require.True(t, app.OwnedBy("author"))
		moved := app
		moved.Group = domain.AppGroup{ID: "ops", Path: "operations", Name: "Operations"}
		require.NoError(t, tx.SaveApp(app, moved))
		updated, err := tx.AppByPath("operations/desk")
		require.NoError(t, err)
		require.Equal(t, "sales", updated.ManagementGroupID)
		for _, path := range []string{"sales/previous", "sales/desk"} {
			kind, target, err := tx.LookupRedirect(path)
			require.NoError(t, err)
			require.Equal(t, "app", kind)
			require.Equal(t, app.ID, target)
			available, err := tx.PathAvailable(path, "app", "other")
			require.NoError(t, err)
			require.False(t, available)
		}
		for _, id := range []string{"sales", "ops"} {
			maintained, err := tx.MaintainedApps(domain.Actor{PersonID: "manager", GroupRoles: map[string]string{id: "manager"}})
			require.NoError(t, err)
			require.Equal(t, id == "sales", len(maintained) == 1)
		}
		// A missing Directory group must remain a dangling real ID, never a
		// personal record or a root-level synthetic URL.
		tx.DirectoryGroups = nil
		dangling, err := tx.App(app.ID)
		require.NoError(t, err)
		require.Equal(t, domain.AppGroup{ID: "ops"}, dangling.Group)
		require.False(t, dangling.Personal())
		require.Empty(t, dangling.CanonicalPath)
		return nil
	}))
	err = db.Do(t.Context(), true, func(tx *Tx) error {
		tx.DirectoryGroups = groups
		return tx.CreateApp(domain.App{ID: "other", Slug: "desk", Group: domain.AppGroup{ID: "sales", Path: "sales"}, CreatedBy: domain.Person{ID: "owner"}})
	})
	var failure *httpx.Error
	require.ErrorAs(t, err, &failure)
	require.Equal(t, "slug_taken", failure.Code)
}

func TestPersonalAddressesSurviveDuplicateSlugsAndDepartmentChanges(t *testing.T) {
	db, _ := testutil.Database(t, Open)
	owner := domain.Actor{PersonID: "owner"}
	manager := domain.Actor{PersonID: "manager", GroupRoles: map[string]string{"sales": "manager"}}
	group := domain.AppGroup{ID: "sales", Path: "sales", Name: "Sales"}
	groups := []domain.Group{{ID: group.ID, Name: group.Name, Path: group.Path}}
	require.NoError(t, db.Do(t.Context(), true, func(tx *Tx) error {
		tx.DirectoryGroups = groups
		for _, id := range []string{"first", "second"} {
			name := "desk-" + id
			require.NoError(t, tx.CreateApp(domain.App{ID: id, Slug: "desk", DisplayName: "Desk", AppName: &name, CreatedBy: domain.Person{ID: owner.PersonID}}))
			app, err := tx.AppByAppName(name)
			require.NoError(t, err)
			require.Equal(t, "-/personal/"+id, app.CanonicalPath)
			require.Equal(t, "private", app.Share.Scope)
			require.Equal(t, "off", app.Contribution.Scope)
			available, err := tx.PathAvailable(app.CanonicalPath, "app", "other")
			require.NoError(t, err)
			require.False(t, available)
		}
		var unassigned int
		require.NoError(t, tx.SQL.QueryRowContext(tx.Context, `SELECT count(*) FROM apps WHERE group_id IS NULL AND management_group_id IS NULL`).Scan(&unassigned))
		require.Equal(t, 2, unassigned)
		mine, err := tx.Apps(owner, "mine", "", "Desk")
		require.NoError(t, err)
		require.Len(t, mine, 2)
		before, err := tx.AppsInSubtree("sales")
		require.NoError(t, err)
		require.Empty(t, before)
		first, err := tx.AppByPath("-/personal/first")
		require.NoError(t, err)
		moved := first
		moved.Group = group
		require.NoError(t, tx.SaveApp(first, moved))
		byPath, err := tx.AppByPath(first.CanonicalPath)
		require.NoError(t, err)
		require.Equal(t, first.ID, byPath.ID)
		require.Equal(t, group, byPath.Group)
		require.Empty(t, byPath.ManagementGroupID)
		_, err = tx.AppByPath("sales/desk")
		require.ErrorIs(t, err, sql.ErrNoRows)
		suggested, err := tx.SuggestSlug("desk", "sales")
		require.NoError(t, err)
		require.Equal(t, "desk", suggested)
		after, err := tx.AppsInSubtree("sales")
		require.NoError(t, err)
		require.Len(t, after, 1)
		require.Equal(t, first.CanonicalPath, after[0].CanonicalPath)
		maintained, err := tx.MaintainedApps(manager)
		require.NoError(t, err)
		require.Empty(t, maintained)

		// Exercise both orders: group creation after a personal assignment,
		// then another personal assignment after the group slug is occupied.
		require.NoError(t, tx.CreateApp(domain.App{ID: "group-born", Slug: suggested, DisplayName: "Desk", Group: group, CreatedBy: domain.Person{ID: owner.PersonID}}))
		second, err := tx.App("second")
		require.NoError(t, err)
		moved = second
		moved.Group = group
		require.NoError(t, tx.SaveApp(second, moved))
		for path, id := range map[string]string{"sales/desk": "group-born", "-/personal/first": "first", "-/personal/second": "second"} {
			resolved, err := tx.AppByPath(path)
			require.NoError(t, err)
			require.Equal(t, id, resolved.ID)
			require.Equal(t, path, resolved.CanonicalPath)
			require.Equal(t, group, resolved.Group)
		}
		suggested, err = tx.SuggestSlug("desk", "sales")
		require.NoError(t, err)
		require.Equal(t, "desk-2", suggested)
		return nil
	}))
	// Bypass the store's availability check to exercise the database fence.
	err := db.Do(t.Context(), true, func(tx *Tx) error {
		return tx.Exec(`INSERT INTO apps(id,group_id,management_group_id,slug,display_name,created_by,share_scope)
			VALUES('duplicate','sales','sales','desk','Desk','owner','private')`)
	})
	var failure *httpx.Error
	require.ErrorAs(t, err, &failure)
	require.Equal(t, "slug_taken", failure.Code)
	require.NoError(t, db.Do(t.Context(), true, func(tx *Tx) error {
		first, err := tx.AppByPath("-/personal/first")
		require.NoError(t, err)
		require.Equal(t, group.ID, first.Group.ID)
		require.Equal(t, "-/personal/first", first.CanonicalPath)
		require.NoError(t, tx.DeleteApp(first.ID))
		_, err = tx.AppByPath(first.CanonicalPath)
		require.ErrorIs(t, err, sql.ErrNoRows)
		second, err := tx.AppByPath("-/personal/second")
		require.NoError(t, err)
		require.Equal(t, "second", second.ID)
		require.Equal(t, group.ID, second.Group.ID)
		tx.DirectoryGroups = groups
		groupApp, err := tx.AppByPath("sales/desk")
		require.NoError(t, err)
		require.Equal(t, "group-born", groupApp.ID)
		return nil
	}))
}
