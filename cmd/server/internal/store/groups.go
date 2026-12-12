package store

import (
	"strings"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
)

func (t *Tx) groupAddress(path string) (groupID, slug string) {
	i := strings.LastIndexByte(path, '/')
	if i > 0 {
		for _, g := range t.DirectoryGroups {
			if g.Path == path[:i] {
				return g.ID, path[i+1:]
			}
		}
	}
	return "", ""
}

// PathAvailable checks reservations without hydrating another app's people.
// All catalog writers hold the same transaction-scoped allocation lock.
func (t *Tx) PathAvailable(path, kind, id string) (bool, error) {
	for _, g := range t.DirectoryGroups {
		if g.Path == path {
			return false, nil
		}
	}
	groupID, slug := t.groupAddress(path)
	var occupied bool
	err := t.SQL.QueryRowContext(t.Context, `SELECT
		EXISTS(SELECT 1 FROM apps WHERE id<>$3 AND (personal_path=$1 OR (personal_path IS NULL AND group_id=$4 AND slug=$5)))
		OR EXISTS(SELECT 1 FROM redirects WHERE old_path=$1 AND NOT (kind=$2 AND id=$3))`,
		path, kind, id, groupID, slug).Scan(&occupied)
	return !occupied, err
}

func (t *Tx) reserveAppPath(app domain.App) error {
	if !domain.ValidSlug(app.Slug) {
		return httpx.Invalid("slug must be a valid, non-reserved label of at most 63 characters")
	}
	if !app.Personal() && app.Group.Path == "" {
		t.hydrateGroup(&app)
	}
	path := app.Path()
	if path == "" {
		// Direct seed/import writes may carry only the opaque Directory ID.
		// Never mint a root-level alias from a missing Directory group.
		return nil
	}
	available, err := t.PathAvailable(path, "app", app.ID)
	if err != nil {
		return err
	}
	if !available || (!app.Personal() && strings.HasPrefix(path, "-/")) {
		return httpx.Fail(409, "slug_taken", "This path is already in use")
	}
	return nil
}

func (t *Tx) Redirect(path, kind, id string) error {
	// Returning to an earlier address is safe only for the same app. A
	// different target must hit the primary key and roll back the move.
	return t.Exec(`INSERT INTO redirects(old_path,kind,id)
		SELECT $1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM redirects WHERE old_path=$1 AND kind=$2 AND id=$3)`,
		strings.Trim(path, "/"), kind, id)
}

func (t *Tx) LookupRedirect(path string) (kind, id string, err error) {
	err = t.SQL.QueryRowContext(t.Context, `SELECT kind,id FROM redirects WHERE old_path=$1`, path).Scan(&kind, &id)
	return
}

func (t *Tx) hydrate(people ...*domain.Person) error {
	if t.HydratePeople == nil {
		return nil
	}
	ids := make([]string, 0, len(people))
	for _, p := range people {
		if p != nil {
			ids = append(ids, p.ID)
		}
	}
	found, err := t.HydratePeople(ids)
	if err != nil {
		return err
	}
	for _, p := range people {
		if p != nil {
			*p = found[p.ID]
		}
	}
	return nil
}
func (t *Tx) hydrateGroup(app *domain.App) {
	if app.Group.ID == "" {
		return
	}
	for _, g := range t.DirectoryGroups {
		if g.ID == app.Group.ID {
			app.Group = domain.AppGroup{ID: g.ID, Path: g.Path, Name: g.Name}
			if !app.Personal() {
				app.CanonicalPath = app.Path()
			}
			return
		}
	}
}

func (t *Tx) hydrateAppPeople(apps []domain.App) error {
	refs := []*domain.Person{}
	for i := range apps {
		app := &apps[i]
		refs = append(refs, &app.CreatedBy)
		for j := range app.Owners {
			refs = append(refs, &app.Owners[j])
		}
	}
	return t.hydrate(refs...)
}
