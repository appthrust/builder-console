package api

import (
	"database/sql"
	"errors"
	"slices"
	"strings"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/google/uuid"
)

func (a *API) apps(s *request) (any, int, error) {
	query := s.r.URL.Query()
	scope := query.Get("scope")
	if scope == "" {
		scope = "all"
	}
	if scope != "all" && scope != "mine" && scope != "company" && scope != "directory" {
		return nil, 0, httpx.Invalid("scope must be mine, company, all, or directory")
	}
	groupPath := ""
	id := query.Get("group")
	if id != "" {
		g, err := s.findGroup(id)
		if err != nil {
			return nil, 0, err
		}
		groupPath = g.Path
	}
	if scope == "directory" {
		apps, err := s.tx.DirectoryApps(s.actor, groupPath, query.Get("q"), query.Get("ownerId"))
		if err != nil {
			return nil, 0, err
		}
		entries := make([]domain.DirectoryEntry, len(apps))
		for i, app := range apps {
			app = s.appForCaller(app)
			entries[i] = domain.EntryOf(app, app.Permissions.Use)
		}
		return appList[domain.DirectoryEntry]{Items: entries}, 200, nil
	}
	apps, err := s.tx.Apps(s.actor, scope, groupPath, query.Get("q"))
	for i := range apps {
		apps[i] = s.appForCaller(apps[i])
	}
	return appList[domain.App]{Items: apps}, 200, err
}

type appList[T any] struct {
	Items []T `json:"items"`
}

func (s *request) appForCaller(app domain.App) domain.App {
	app.Permissions = domain.Capabilities(s.actor, app)
	if s.person.ID != app.CreatedBy.ID || !app.OwnedBy(s.person.ID) {
		app.LifecycleOperationID = ""
	}
	return app
}

func (a *API) app(s *request) (any, int, error) {
	app, err := s.tx.App(s.r.PathValue("id"))
	if err != nil {
		return nil, 0, err
	}
	if !s.actor.Visible(app) {
		return nil, 0, httpx.NotFound()
	}
	return s.appForCaller(app), 200, nil
}

func (s *request) boundApp() (domain.App, error) {
	app, err := s.tx.App(s.r.PathValue("id"))
	if err != nil {
		return app, err
	}
	if !s.actor.DirectoryVisible(app) {
		return app, httpx.NotFound()
	}
	return app, nil
}

func (a *API) directoryEntry(s *request) (any, int, error) {
	app, err := s.boundApp()
	if err != nil {
		return nil, 0, err
	}
	app = s.appForCaller(app)
	return domain.EntryOf(app, app.Permissions.Use), 200, nil
}

func (a *API) appByPath(s *request) (any, int, error) {
	path, err := normalizedPath(s.r.PathValue("path"))
	if err != nil {
		return nil, 0, err
	}
	app, err := s.tx.AppByPath(path)
	if err != nil {
		return nil, 0, err
	}
	if !s.actor.Visible(app) {
		return nil, 0, httpx.NotFound()
	}
	return s.appForCaller(app), 200, nil
}

type appInput struct {
	DisplayName          *string                    `json:"displayName"`
	Description          *string                    `json:"description"`
	Icon                 *string                    `json:"icon"`
	Tags                 *[]string                  `json:"tags"`
	Guide                *string                    `json:"guide"`
	Capabilities         *[]string                  `json:"capabilities"`
	GroupID              *string                    `json:"groupId"`
	Slug                 *string                    `json:"slug"`
	Share                *domain.SharePolicy        `json:"share"`
	Contribution         *domain.ContributionPolicy `json:"contribution"`
	OwnerIDs             *[]string                  `json:"ownerIds"`
	LifecycleOperationID *string                    `json:"lifecycleOperationId"`
}

func (s *request) applyApp(input appInput, app *domain.App, creating bool) error {
	if input.DisplayName != nil {
		app.DisplayName = strings.TrimSpace(*input.DisplayName)
	}
	if input.Description != nil {
		app.Description = *input.Description
	}
	if input.Icon != nil {
		app.Icon = *input.Icon
	}
	if input.Tags != nil {
		app.Tags = *input.Tags
	}
	if input.Guide != nil {
		if err := domain.ValidateLongText("guide", *input.Guide); err != nil {
			return err
		}
		app.Guide = *input.Guide
	}
	if input.Capabilities != nil {
		if err := domain.ValidateCapabilities(*input.Capabilities); err != nil {
			return err
		}
		for i, value := range *input.Capabilities {
			(*input.Capabilities)[i] = strings.TrimSpace(value)
		}
		app.Capabilities = *input.Capabilities
	}
	if input.Slug != nil {
		app.Slug = *input.Slug
	}
	if input.GroupID != nil && (*input.GroupID == "" || *input.GroupID != app.Group.ID) {
		group, err := s.findGroup(*input.GroupID)
		if err != nil || group.ID == "" || group.Path == "" || !slices.Contains(s.effectiveGroupIDs, group.ID) {
			return httpx.Invalid("groupId must be one of your directory groups")
		}
		app.Group = domain.AppGroup{ID: group.ID, Name: group.Name, Path: group.Path}
	}
	if app.DisplayName == "" {
		return httpx.Invalid("displayName is required")
	}
	if creating {
		app.SetCreationDefaults()
	}
	if input.Share != nil {
		app.Share = *input.Share
	}
	if input.Contribution != nil {
		if input.Contribution.Scope == "group" && app.Personal() {
			return httpx.Invalid("Group contributions require a management group")
		}
		switch input.Contribution.Scope {
		case "off", "group", "company":
			app.Contribution = *input.Contribution
		default:
			return httpx.Invalid("contribution.scope must be off, group, or company")
		}
	}
	if app.Tags == nil {
		app.Tags = []string{}
	}
	if app.Capabilities == nil {
		app.Capabilities = []string{}
	}
	if app.Share.GroupIDs == nil {
		app.Share.GroupIDs = []string{}
	}
	if app.Share.ExtraPersonIDs == nil {
		app.Share.ExtraPersonIDs = []string{}
	}
	switch app.Share.Scope {
	case "group":
		if len(app.Share.GroupIDs) == 0 {
			return httpx.Invalid("share.groupIds must include at least one group")
		}
	case "private", "company", "public":
	default:
		return httpx.Invalid("share.scope must be private, group, company, or public")
	}
	if input.Share != nil {
		for _, id := range app.Share.GroupIDs {
			if _, err := s.findGroup(id); err != nil || id == "" {
				return httpx.Invalid("groupId must be one of your directory groups")
			}
		}
		for _, id := range app.Share.ExtraPersonIDs {
			if _, err := s.personByID(id); err != nil {
				return err
			}
		}
	}
	return nil
}

func departmentRequired() error {
	return httpx.Fail(400, "department_required", "This Project requires a department")
}

func (a *API) createApp(s *request) (any, int, error) {
	if !s.actor.CanCreateApps {
		return nil, 0, httpx.Forbidden()
	}
	var input appInput
	if err := decode(s, &input); err != nil {
		return nil, 0, err
	}
	if input.OwnerIDs != nil {
		return nil, 0, httpx.Invalid("ownerIds can only be changed after creation")
	}
	if input.LifecycleOperationID != nil {
		return nil, 0, httpx.Invalid("lifecycleOperationId can only be linked to an existing draft")
	}
	if input.GroupID == nil && a.requireDepartment {
		return nil, 0, departmentRequired()
	}
	app := domain.App{ID: uuid.NewString(), CreatedBy: s.person}
	if err := s.applyApp(input, &app, true); err != nil {
		return nil, 0, err
	}
	if app.Share.Scope == "public" && !s.actor.IsConsoleAdmin {
		return nil, 0, httpx.Forbidden()
	}
	if slices.Contains(app.Share.ExtraPersonIDs, s.person.ID) {
		return nil, 0, httpx.Invalid("A person cannot be both an owner and an extra viewer")
	}
	base, err := domain.DeriveSlug(app.DisplayName)
	if err != nil {
		return nil, 0, err
	}
	if input.Slug == nil {
		app.Slug, err = s.tx.SuggestSlug(base, app.Group.Path)
		if err != nil {
			return nil, 0, err
		}
	}
	name, err := s.tx.SuggestAppName(base)
	if err != nil {
		return nil, 0, err
	}
	app.AppName = &name
	if err := s.tx.CreateApp(app); err != nil {
		return nil, 0, err
	}
	created, err := s.tx.App(app.ID)
	return s.appForCaller(created), 201, err
}

func (s *request) editableApp() (domain.App, error) {
	app, err := s.tx.App(s.r.PathValue("id"))
	if err != nil {
		return app, err
	}
	// Managers can maintain their group's records without gaining private-app
	// visibility through GET or the catalog. Other invisible targets stay 404.
	if !s.actor.EditApp(app) {
		if !s.actor.Visible(app) {
			return app, httpx.NotFound()
		}
		return app, httpx.Forbidden()
	}
	return app, nil
}

func (a *API) patchApp(s *request) (any, int, error) {
	app, err := s.editableApp()
	if err != nil {
		return nil, 0, err
	}
	var input appInput
	if err := decode(s, &input); err != nil {
		return nil, 0, err
	}
	if input.LifecycleOperationID != nil {
		id := *input.LifecycleOperationID
		input.LifecycleOperationID = nil
		if input != (appInput{}) {
			return nil, 0, httpx.Invalid("Link the creation operation separately from app edits")
		}
		return a.linkLifecycleOperation(s, app, id)
	}
	if !app.LegacyAccess() && (input.Share != nil || input.OwnerIDs != nil) {
		return nil, 0, httpx.Conflict("Console access changes are closed for this app")
	}
	updated := app
	if err := s.applyApp(input, &updated, false); err != nil {
		return nil, 0, err
	}
	if updated.Share.Scope == "public" && app.Share.Scope != "public" && !s.actor.IsConsoleAdmin {
		return nil, 0, httpx.Forbidden()
	}
	ownerIDs := make([]string, 0, len(app.Owners))
	for _, owner := range app.Owners {
		ownerIDs = append(ownerIDs, owner.ID)
	}
	if input.OwnerIDs != nil {
		ownerIDs = *input.OwnerIDs
	}
	if len(ownerIDs) == 0 {
		return nil, 0, httpx.Invalid("At least one owner is required")
	}
	for _, id := range updated.Share.ExtraPersonIDs {
		if slices.Contains(ownerIDs, id) {
			return nil, 0, httpx.Invalid("A person cannot be both an owner and an extra viewer")
		}
	}
	if input.OwnerIDs != nil {
		for _, id := range *input.OwnerIDs {
			if _, err := s.personByID(id); err != nil {
				return nil, 0, err
			}
		}
		if err := s.tx.SaveOwners(app.ID, *input.OwnerIDs); err != nil {
			return nil, 0, err
		}
	}
	if err := s.tx.SaveApp(app, updated); err != nil {
		return nil, 0, err
	}
	updated, err = s.tx.App(app.ID)
	return s.appForCaller(updated), 200, err
}

func (a *API) bindApp(s *request) (any, int, error) {
	app, err := s.editableApp()
	if err != nil {
		return nil, 0, err
	}
	var input bindInput
	if err := decode(s, &input); err != nil {
		return nil, 0, err
	}
	if !domain.ValidSlug(input.StackID) || !domain.ValidSlug(input.AppName) {
		return nil, 0, httpx.Invalid("stackId and appName must be valid DNS labels")
	}
	var applicationID string
	if !app.Bound() {
		if app.Group.ID == "" && a.requireDepartment {
			return nil, 0, departmentRequired()
		}
		if app.Group.ID != "" && (app.Group.Path == "" || !slices.Contains(s.effectiveGroupIDs, app.Group.ID)) {
			return nil, 0, httpx.Invalid("groupId must be one of your directory groups")
		}
		if app.Personal() && !s.actor.CanCreateApps {
			return nil, 0, httpx.Forbidden()
		}
		applicationID, err = a.verifiedBinding(s, app, input)
		if err != nil {
			return nil, 0, err
		}
	}
	if err := s.tx.Bind(app, input.StackID, input.AppName, applicationID); err != nil {
		return nil, 0, err
	}
	app, err = s.tx.App(app.ID)
	return s.appForCaller(app), 200, err
}

func (a *API) deleteApp(s *request) (any, int, error) {
	app, err := s.editableApp()
	if err != nil {
		return nil, 0, err
	}
	if err := a.verifyRemoval(s, app); err != nil {
		return nil, 0, err
	}
	return nil, 204, s.tx.DeleteApp(app.ID)
}

type resolution struct {
	Kind        string `json:"kind"`
	ID          string `json:"id"`
	CurrentPath string `json:"currentPath"`
}

func (a *API) resolve(s *request) (any, int, error) {
	path, err := normalizedPath(s.r.URL.Query().Get("path"))
	if err != nil {
		return nil, 0, err
	}
	personal := strings.HasPrefix(path, domain.PersonalAppPathPrefix)
	if !personal {
		for _, group := range s.groups {
			if group.Path == path {
				return resolution{Kind: "group", ID: group.ID, CurrentPath: "/" + group.Path}, 200, nil
			}
		}
	}
	app, err := s.tx.AppByPath(path)
	if err == nil {
		return s.resolveApp(app)
	}
	if personal || !errors.Is(err, sql.ErrNoRows) {
		return nil, 0, err
	}
	kind, id, err := s.tx.LookupRedirect(path)
	if err != nil {
		return nil, 0, err
	}
	if kind == "group" {
		group, err := s.findGroup(id)
		return resolution{Kind: kind, ID: id, CurrentPath: "/" + group.Path}, 200, err
	}
	app, err = s.tx.App(id)
	if err != nil {
		return nil, 0, err
	}
	return s.resolveApp(app)
}

func (s *request) resolveApp(app domain.App) (any, int, error) {
	if app.CanonicalPath == "" {
		return nil, 0, httpx.NotFound()
	}
	kind := "app"
	if !s.actor.Visible(app) {
		if !s.actor.DirectoryVisible(app) {
			return nil, 0, httpx.NotFound()
		}
		kind = "entry"
	}
	return resolution{Kind: kind, ID: app.ID, CurrentPath: "/" + app.CanonicalPath}, 200, nil
}
