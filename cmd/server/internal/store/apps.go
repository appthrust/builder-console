package store

import (
	"database/sql"
	"encoding/json"
	"github.com/appthrust/appserver-go/appserver/httpx"
	"strings"

	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/lib/pq"
)

// These three parameters are always person ID, admin flag, and accessible share
// group IDs. Keep the visibility predicate shared by lists and count badges.
const visibleSQL = `$2 OR EXISTS(SELECT 1 FROM app_owners o WHERE o.app_id=a.id AND o.person_id=$1)
	OR (a.application_iam='' AND (a.share_scope IN ('company','public') OR $1=ANY(a.share_extra_person_ids)
	OR (a.share_scope='group' AND a.share_group_ids && $3::text[])))`

const appSelect = `SELECT a.id,a.slug,a.display_name,a.description,a.icon,a.tags,a.guide,a.capabilities,a.stack_id,a.app_name,
	a.share_scope,a.share_group_ids,a.share_extra_person_ids,a.created_at,a.updated_at,
	COALESCE(a.group_id,''),a.created_by,a.contribution_scope,
	COALESCE(a.management_group_id,''),COALESCE(a.personal_path,''),
	COALESCE(a.lifecycle_operation_id,''),COALESCE(a.application_id,a.application_iam_target->>'app',''),a.application_iam,
	COALESCE((SELECT jsonb_agg(jsonb_build_object('id',o.person_id) ORDER BY o.person_id)
	FROM app_owners o WHERE o.app_id=a.id),'[]'::jsonb),
	COALESCE((SELECT jsonb_agg(jsonb_build_object('id',s.id,'caption',s.caption,'width',s.width,'height',s.height) ORDER BY s.position)
	FROM app_screenshots s WHERE s.app_id=a.id),'[]'::jsonb)
	FROM apps a `

type scanner interface{ Scan(...any) error }

func scanApp(row scanner) (domain.App, error) {
	var a domain.App
	var owners, screenshots []byte
	err := row.Scan(&a.ID, &a.Slug, &a.DisplayName, &a.Description, &a.Icon, pq.Array(&a.Tags), &a.Guide, pq.Array(&a.Capabilities), &a.StackID, &a.AppName,
		&a.Share.Scope, pq.Array(&a.Share.GroupIDs), pq.Array(&a.Share.ExtraPersonIDs), &a.CreatedAt, &a.UpdatedAt,
		&a.Group.ID, &a.CreatedBy.ID, &a.Contribution.Scope, &a.ManagementGroupID, &a.CanonicalPath,
		&a.LifecycleOperationID, &a.ApplicationID, &a.ApplicationIAM, &owners, &screenshots)
	if err == nil {
		err = json.Unmarshal(owners, &a.Owners)
	}
	if err == nil {
		err = json.Unmarshal(screenshots, &a.Screenshots)
	}
	if a.Tags == nil {
		a.Tags = []string{}
	}
	if a.Capabilities == nil {
		a.Capabilities = []string{}
	}
	return a, err
}

func (t *Tx) App(id string) (domain.App, error) {
	app, err := scanApp(t.SQL.QueryRowContext(t.Context, appSelect+` WHERE a.id=$1`, id))
	if err != nil {
		return app, err
	}
	t.hydrateGroup(&app)
	apps := []domain.App{app}
	err = t.hydrateAppPeople(apps)
	return apps[0], err
}

func (t *Tx) AppByStackID(stackID string) (domain.App, error) {
	var id string
	if err := t.SQL.QueryRowContext(t.Context, `SELECT id FROM apps WHERE stack_id=$1`, stackID).Scan(&id); err != nil {
		return domain.App{}, err
	}
	return t.App(id)
}

func (t *Tx) OwnsAnyApp(personID string) (bool, error) {
	var owns bool
	err := t.SQL.QueryRowContext(t.Context, `SELECT EXISTS(SELECT 1 FROM app_owners WHERE person_id=$1)`, personID).Scan(&owns)
	return owns, err
}

func (t *Tx) MaintainedApps(actor domain.Actor) ([]domain.App, error) {
	managed := make([]string, 0, len(actor.GroupRoles))
	for id, role := range actor.GroupRoles {
		if role == "manager" {
			managed = append(managed, id)
		}
	}
	apps, err := collectApps(t.SQL.QueryContext(t.Context, appSelect+` WHERE $2 OR a.management_group_id=ANY($3::text[])
		OR EXISTS(SELECT 1 FROM app_owners o WHERE o.app_id=a.id AND o.person_id=$1)
		ORDER BY a.id`, actor.PersonID, actor.IsConsoleAdmin, pq.Array(managed)))
	return t.filterApps(apps, err, "", "")
}

func (t *Tx) AppByPath(path string) (domain.App, error) {
	var row *sql.Row
	if strings.HasPrefix(path, domain.PersonalAppPathPrefix) {
		row = t.SQL.QueryRowContext(t.Context, `SELECT id FROM apps WHERE personal_path=$1`, path)
	} else {
		groupID, slug := t.groupAddress(path)
		if groupID == "" {
			return domain.App{}, sql.ErrNoRows
		}
		// A department on a personal entry does not create a second address.
		row = t.SQL.QueryRowContext(t.Context, `SELECT id FROM apps WHERE group_id=$1 AND slug=$2 AND personal_path IS NULL`, groupID, slug)
	}
	var id string
	if err := row.Scan(&id); err != nil {
		return domain.App{}, err
	}
	return t.App(id)
}

func (t *Tx) AppByAppName(appName string) (domain.App, error) {
	app, err := scanApp(t.SQL.QueryRowContext(t.Context, appSelect+` WHERE a.app_name=$1`, appName))
	if err == nil {
		t.hydrateGroup(&app)
	}
	return app, err
}

func collectApps(rows *sql.Rows, err error) ([]domain.App, error) {
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []domain.App{}
	for rows.Next() {
		a, err := scanApp(rows)
		if err != nil {
			return nil, err
		}
		result = append(result, a)
	}
	return result, rows.Err()
}

func (t *Tx) Apps(actor domain.Actor, scope, groupPath, query string) ([]domain.App, error) {
	apps, err := collectApps(t.SQL.QueryContext(t.Context, appSelect+` WHERE (`+visibleSQL+`)
		AND ($4<>'mine' OR EXISTS(SELECT 1 FROM app_owners o WHERE o.app_id=a.id AND o.person_id=$1))
		AND ($4<>'company' OR (a.application_iam='' AND a.share_scope IN ('company','public')))
		ORDER BY a.updated_at DESC,a.id`, actor.PersonID, actor.IsConsoleAdmin, pq.Array(actor.ShareGroupIDs), scope))
	return t.filterApps(apps, err, groupPath, query)
}

// DirectoryApps mirrors Actor.DirectoryVisible. Only group-born apps have
// introductions visible to people who cannot open the app.
func (t *Tx) DirectoryApps(actor domain.Actor, groupPath, query, ownerID string) ([]domain.App, error) {
	apps, err := collectApps(t.SQL.QueryContext(t.Context, appSelect+` WHERE a.stack_id IS NOT NULL
		AND (a.personal_path IS NULL OR (`+visibleSQL+`))
		AND ($4='' OR EXISTS(SELECT 1 FROM app_owners o WHERE o.app_id=a.id AND o.person_id=$4))
		ORDER BY a.updated_at DESC,a.id`, actor.PersonID, actor.IsConsoleAdmin, pq.Array(actor.ShareGroupIDs), ownerID))
	return t.filterApps(apps, err, groupPath, query)
}

// BoundApps is for authority checks only. Shared resources must be checked
// against all bindings, including those hidden from the caller's directory.
func (t *Tx) BoundApps() ([]domain.App, error) {
	return collectApps(t.SQL.QueryContext(t.Context, appSelect+` WHERE a.stack_id IS NOT NULL`))
}

func (t *Tx) AppsInSubtree(path string) ([]domain.App, error) {
	apps, err := collectApps(t.SQL.QueryContext(t.Context, appSelect+` ORDER BY a.updated_at DESC,a.id`))
	return t.filterApps(apps, err, path, "")
}

func (t *Tx) filterApps(apps []domain.App, err error, groupPath, query string) ([]domain.App, error) {
	if err != nil {
		return nil, err
	}
	query = strings.ToLower(query)
	result := apps[:0]
	for i := range apps {
		a := &apps[i]
		t.hydrateGroup(a)
		if groupPath != "" && (a.Group.ID == "" || !domain.Within(a.Group.Path, groupPath)) {
			continue
		}
		if query != "" && !strings.Contains(strings.ToLower(a.DisplayName+" "+a.Description+" "+strings.Join(a.Tags, " ")+" "+a.Group.Name+" "+strings.Join(a.Capabilities, " ")), query) {
			continue
		}
		result = append(result, *a)
	}
	return result, t.hydrateAppPeople(result)
}

func (t *Tx) AvailableAppName(name, id string) (bool, error) {
	var occupied bool
	err := t.SQL.QueryRowContext(t.Context, `SELECT EXISTS(SELECT 1 FROM apps WHERE app_name=$1 AND id<>$2)`, name, id).Scan(&occupied)
	return !occupied, err
}

func (t *Tx) SuggestSlug(base, groupPath string) (string, error) {
	if groupPath == "" {
		// The personal URL is the immutable ID; the slug is display metadata.
		return base, nil
	}
	for n := 1; ; n++ {
		slug := domain.NumberedSlug(base, n)
		available, err := t.PathAvailable(groupPath+"/"+slug, "app", "")
		if err != nil || available {
			return slug, err
		}
	}
}

func (t *Tx) SuggestAppName(base string) (string, error) {
	for n := 1; ; n++ {
		name := domain.NumberedSlug(base, n)
		available, err := t.AvailableAppName(name, "")
		if err != nil || available {
			return name, err
		}
	}
}

func (t *Tx) CreateApp(a domain.App) error {
	a.SetCreationDefaults()
	if a.Personal() && (a.Share.Scope != "private" || len(a.Share.GroupIDs) != 0 || len(a.Share.ExtraPersonIDs) != 0 || a.Contribution.Scope != "off") {
		return httpx.Invalid("Personal apps must start private without viewers or contributions")
	}
	if err := t.reserveAppPath(a); err != nil {
		return err
	}
	if err := t.Exec(`INSERT INTO apps(id,group_id,slug,display_name,description,icon,tags,app_name,share_scope,share_group_ids,share_extra_person_ids,created_by,guide,capabilities,contribution_scope,management_group_id)
		VALUES($1,NULLIF($2,''),$3,$4,$5,$6,COALESCE($7::text[],'{}'),$8,$9,COALESCE($10::text[],'{}'),COALESCE($11::text[],'{}'),$12,$13,COALESCE($14::text[],'{}'),$15,NULLIF($2,''))`, a.ID, a.Group.ID, a.Slug, a.DisplayName, a.Description, a.Icon, pq.Array(a.Tags), a.AppName,
		a.Share.Scope, pq.Array(a.Share.GroupIDs), pq.Array(a.Share.ExtraPersonIDs), a.CreatedBy.ID, a.Guide, pq.Array(a.Capabilities), a.Contribution.Scope); err != nil {
		return err
	}
	return t.SaveOwners(a.ID, []string{a.CreatedBy.ID})
}

func (t *Tx) SaveApp(old, a domain.App) error {
	if old.ID != a.ID || old.ManagementGroupID != a.ManagementGroupID {
		return httpx.Invalid("App identity and management group cannot be changed")
	}
	if old.Group.ID != a.Group.ID || old.Slug != a.Slug {
		if err := t.reserveAppPath(a); err != nil {
			return err
		}
		if previous := old.Path(); previous != "" && previous != a.Path() {
			if err := t.Redirect(previous, "app", a.ID); err != nil {
				return err
			}
		}
	}
	return t.Exec(`UPDATE apps SET group_id=NULLIF($2,''),slug=$3,display_name=$4,description=$5,icon=$6,tags=$7,
		share_scope=$8,share_group_ids=$9,share_extra_person_ids=$10,guide=$11,capabilities=COALESCE($12::text[],'{}'),contribution_scope=$13,updated_at=now() WHERE id=$1`,
		a.ID, a.Group.ID, a.Slug, a.DisplayName, a.Description, a.Icon, pq.Array(a.Tags), a.Share.Scope, pq.Array(a.Share.GroupIDs), pq.Array(a.Share.ExtraPersonIDs), a.Guide, pq.Array(a.Capabilities), a.Contribution.Scope)
}

func (t *Tx) SaveOwners(appID string, ids []string) error {
	if len(ids) == 0 {
		return httpx.Invalid("At least one owner is required")
	}
	if err := t.Exec(`DELETE FROM app_owners WHERE app_id=$1`, appID); err != nil {
		return err
	}
	return t.Exec(`INSERT INTO app_owners(app_id,person_id) SELECT $1,unnest($2::text[]) ON CONFLICT DO NOTHING`, appID, pq.Array(ids))
}

func (t *Tx) LinkLifecycleOperation(appID, creatorID, operationID string) error {
	result, err := t.SQL.ExecContext(t.Context, `UPDATE apps SET lifecycle_operation_id=$3,updated_at=now()
		WHERE id=$1 AND created_by=$2 AND stack_id IS NULL AND lifecycle_operation_id IS NULL
		AND EXISTS (SELECT 1 FROM app_owners WHERE app_id=$1 AND person_id=$2)`, appID, creatorID, operationID)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err == nil && n == 0 {
		return httpx.Conflict("The draft cannot be linked to this operation")
	}
	return err
}

func (t *Tx) Bind(a domain.App, stackID, appName, applicationID string) error {
	result, err := t.SQL.ExecContext(t.Context, `UPDATE apps SET stack_id=$2,app_name=$3,application_id=NULLIF($4,''),updated_at=now()
		WHERE id=$1 AND stack_id IS NULL`, a.ID, stackID, appName, applicationID)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err == nil && n == 0 {
		return httpx.Fail(409, "already_bound", "The app is already bound to a platform stack")
	}
	return err
}

func (t *Tx) DeleteApp(id string) error {
	if err := t.Exec(`DELETE FROM redirects WHERE kind='app' AND id=$1`, id); err != nil {
		return err
	}
	return t.Exec(`DELETE FROM apps WHERE id=$1`, id)
}
