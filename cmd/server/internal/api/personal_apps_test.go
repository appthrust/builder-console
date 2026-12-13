package api

import (
	"testing"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/appserver-go/appserver/launcherentries"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/stretchr/testify/require"
)

func TestPersonalAppCreationAndVisibility(t *testing.T) {
	h := newHarness(t)
	me := call[map[string]any](h, "builder", "GET", "/me", nil, 200)
	require.Equal(t, true, me["canCreateApps"])
	require.Equal(t, false, me["requireDepartment"])
	require.Equal(t, []any{}, me["effectiveGroupIds"])
	input := map[string]string{"displayName": "Private Desk"}
	created := call[map[string]any](h, "builder", "POST", "/apps", input, 201)
	require.NotContains(t, created, "group")
	require.NotContains(t, created, "managementGroupId")
	id := created["id"].(string)
	path := "-/personal/" + id
	require.Equal(t, path, created["path"])
	endpoint := "/apps/" + id
	byPath := "/apps/by-path/" + path
	resolve := "/resolve?path=/" + path
	app := call[domain.App](h, "builder", "GET", endpoint, nil, 200)
	require.True(t, app.OwnedBy(h.directory.person("builder").ID))
	require.True(t, app.Permissions.Maintain)
	require.Equal(t, domain.SharePolicy{Scope: "private", GroupIDs: []string{}, ExtraPersonIDs: []string{}}, app.Share)
	require.Equal(t, "off", app.Contribution.Scope)
	require.Equal(t, "maker", call[meResponse](h, "builder", "GET", "/me", nil, 200).View)
	require.Equal(t, id, call[domain.App](h, "builder", "GET", byPath, nil, 200).ID)
	require.Equal(t, resolution{Kind: "app", ID: id, CurrentPath: "/" + path}, call[resolution](h, "builder", "GET", resolve, nil, 200))
	mine := call[list[domain.App]](h, "builder", "GET", "/apps?scope=mine&q=desk", nil, 200).Data
	require.Len(t, mine, 1)
	require.Equal(t, path, mine[0].CanonicalPath)
	for _, target := range []string{byPath + "/other", "/apps/by-path/-/anything/" + id, resolve + "/other"} {
		call[httpx.Error](h, "builder", "GET", target, nil, 404)
	}
	for _, subject := range []string{"editor", "reader"} {
		call[httpx.Error](h, subject, "GET", endpoint, nil, 404)
		call[httpx.Error](h, subject, "GET", byPath, nil, 404)
		call[httpx.Error](h, subject, "GET", resolve, nil, 404)
		require.Empty(t, call[list[domain.App]](h, subject, "GET", "/apps", nil, 200).Data)
	}
	call[httpx.Error](h, "nonmember", "GET", byPath, nil, 403)
	call[httpx.Error](h, "nonmember", "POST", "/apps", input, 403)
	call[httpx.Error](h, "reader", "POST", "/apps", input, 403)
	call[httpx.Error](h, "editor", "POST", endpoint+"/bind", map[string]string{"stackId": "other", "appName": "other"}, 404)
	platform := newCreationEvidence(h, *app.AppName)
	call[domain.App](h, "builder", "PATCH", endpoint, platform.link(), 200)
	call[domain.App](h, "builder", "POST", endpoint+"/bind", platform.binding(), 200)
	for _, target := range []string{resolve, byPath, endpoint + "/directory-entry", endpoint + "/comments", endpoint + "/access-requests"} {
		call[httpx.Error](h, "editor", "GET", target, nil, 404)
	}
	require.Empty(t, call[list[domain.DirectoryEntry]](h, "editor", "GET", "/apps?scope=directory", nil, 200).Data)
	entry := call[map[string]any](h, "builder", "GET", endpoint+"/directory-entry", nil, 200)
	require.NotContains(t, entry, "group")
	require.Equal(t, path, entry["path"])
	require.Empty(t, call[launcherentries.EntryList](h, "editor", "GET", "/launcher/entries", nil, 200).Items)
	launcher := call[launcherentries.EntryList](h, "builder", "GET", "/launcher/entries", nil, 200).Items
	require.Len(t, launcher, 1)
	require.Nil(t, launcher[0].Group)
	require.Equal(t, launcherentries.Owner, launcher[0].Relation)
	request := call[myAccessRequestResponse](h, "editor", "GET", "/access-requests/mine?appName="+*app.AppName, nil, 200)
	require.False(t, request.Exists)
	call[httpx.Error](h, "editor", "POST", "/access-requests", map[string]string{"appName": *app.AppName}, 404)
}

func TestPersonalAppDepartmentAndOwnerChanges(t *testing.T) {
	h := newHarness(t)
	group := createTestGroup(h, "sales", nil)
	manager := h.directory.person("manager")
	h.setMember(group.ID, manager.ID, "manager")
	creator := h.directory.person("builder")
	h.setMember(group.ID, creator.ID, "member")
	app := call[domain.App](h, "builder", "POST", "/apps", map[string]string{"displayName": "Desk"}, 201)
	require.Empty(t, app.Group.ID, "membership must not automatically select a department")
	endpoint := "/apps/" + app.ID
	require.Empty(t, call[list[domain.App]](h, "builder", "GET", "/apps?group="+group.ID, nil, 200).Data)
	// Revoke membership behind a warm cache. An explicit change uses fresh evidence.
	h.directory.mu.Lock()
	h.directory.memberships = h.directory.memberships[:1]
	h.directory.mu.Unlock()
	move := map[string]string{"groupId": group.ID, "slug": "renamed"}
	call[httpx.Error](h, "builder", "PATCH", endpoint, move, 400)
	call[httpx.Error](h, "admin", "PATCH", endpoint, move, 400)
	h.setMember(group.ID, creator.ID, "member")
	moved := call[domain.App](h, "builder", "PATCH", endpoint, move, 200)
	require.Equal(t, group.ID, moved.Group.ID)
	require.Empty(t, moved.ManagementGroupID)
	require.Equal(t, "renamed", moved.Slug)
	require.Equal(t, app.CanonicalPath, moved.CanonicalPath)
	require.Equal(t, app.Share, moved.Share)
	require.Equal(t, app.Contribution, moved.Contribution)
	require.Equal(t, app.ID, call[domain.App](h, "builder", "GET", "/apps/by-path/"+app.CanonicalPath, nil, 200).ID)
	call[httpx.Error](h, "builder", "GET", "/apps/by-path/sales/renamed", nil, 404)
	require.Len(t, call[list[domain.App]](h, "builder", "GET", "/apps?group="+group.ID, nil, 200).Data, 1)
	for _, patch := range []any{
		map[string]string{"description": "changed"},
		map[string]any{"ownerIds": []string{manager.ID}},
		map[string]any{"share": domain.SharePolicy{Scope: "company"}},
	} {
		call[httpx.Error](h, "manager", "PATCH", endpoint, patch, 404)
	}
	call[httpx.Error](h, "manager", "DELETE", endpoint, nil, 404)
	call[httpx.Error](h, "builder", "PATCH", endpoint, map[string]any{"ownerIds": []string{}}, 400)
	call[httpx.Error](h, "builder", "PATCH", endpoint, map[string]any{"share": domain.SharePolicy{Scope: "public"}}, 403)
	for _, key := range []string{"managementGroupId", "path", "applicationId"} {
		call[httpx.Error](h, "builder", "PATCH", endpoint, map[string]string{key: group.ID}, 400)
	}
	call[domain.App](h, "builder", "PATCH", endpoint, map[string]any{"share": domain.SharePolicy{Scope: "group", GroupIDs: []string{group.ID}}}, 200)
	viewer := call[domain.App](h, "manager", "GET", endpoint, nil, 200)
	require.True(t, viewer.Permissions.Use)
	require.False(t, viewer.Permissions.Maintain)
	call[httpx.Error](h, "manager", "PATCH", endpoint, map[string]any{"ownerIds": []string{manager.ID}}, 403)
	call[httpx.Error](h, "manager", "DELETE", endpoint, nil, 403)
	call[domain.App](h, "builder", "PATCH", endpoint, map[string]any{"ownerIds": []string{manager.ID}, "share": domain.SharePolicy{Scope: "private"}}, 200)
	call[httpx.Error](h, "builder", "DELETE", endpoint, nil, 404)
	call[any](h, "manager", "DELETE", endpoint, nil, 204)
	call[httpx.Error](h, "admin", "GET", "/resolve?path="+app.CanonicalPath, nil, 404)
}

func TestPersonalCreationRejectsAudienceAndDirectoryFailure(t *testing.T) {
	h := newHarness(t)
	group := createTestGroup(h, "sales", nil)
	viewer := h.directory.person("viewer")
	for _, input := range []map[string]any{
		{"share": domain.SharePolicy{Scope: "group", GroupIDs: []string{group.ID}}},
		{"share": domain.SharePolicy{Scope: "private", ExtraPersonIDs: []string{viewer.ID}}},
		{"share": domain.SharePolicy{Scope: "company"}},
		{"contribution": domain.ContributionPolicy{Scope: "group"}},
		{"contribution": domain.ContributionPolicy{Scope: "company"}},
		{"ownerIds": []string{viewer.ID}},
	} {
		input["displayName"] = "Desk"
		call[httpx.Error](h, "builder", "POST", "/apps", input, 400)
	}
	input := map[string]string{"displayName": "Desk"}
	h.directory.down.Store(true)
	failure := call[httpx.Error](h, "builder", "POST", "/apps", input, 503)
	require.Equal(t, "console_link_unavailable", failure.Code)
	h.directory.down.Store(false)
	require.Empty(t, call[list[domain.App]](h, "builder", "GET", "/apps?scope=mine", nil, 200).Data)
	app := call[domain.App](h, "builder", "POST", "/apps", input, 201)
	h.server.Config.Handler.(*API).ConfigureDepartmentPolicy(true)
	failure = call[httpx.Error](h, "builder", "POST", "/apps/"+app.ID+"/bind", map[string]string{"stackId": "desk", "appName": "desk"}, 400)
	require.Equal(t, "department_required", failure.Code)
	require.False(t, call[domain.App](h, "builder", "GET", "/apps/"+app.ID, nil, 200).Bound())
}
