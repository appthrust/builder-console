package api

import (
	"testing"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/stretchr/testify/require"
)

func TestLifecycleOperationLinkIsCreatorOnlyAndReplaySafe(t *testing.T) {
	h := newHarness(t)
	creator := h.directory.person("builder")
	other := h.directory.person("editor")
	input := map[string]string{"displayName": "Quotes"}
	call[httpx.Error](h, "builder", "POST", "/apps", map[string]string{"displayName": "Quotes", "lifecycleOperationId": "op-1"}, 400)
	app := call[domain.App](h, "builder", "POST", "/apps", input, 201)
	endpoint := "/apps/" + app.ID
	call[domain.App](h, "builder", "PATCH", endpoint, map[string]any{"ownerIds": []string{creator.ID, other.ID}}, 200)
	platform := newCreationEvidence(h, "quotes")
	platform.fault.Store("pending")
	link := platform.link()
	for _, actor := range []string{"editor", "admin"} {
		call[httpx.Error](h, actor, "PATCH", endpoint, link, 403)
	}
	for _, value := range []string{"", "../other", "op with spaces"} {
		call[httpx.Error](h, "builder", "PATCH", endpoint, map[string]string{"lifecycleOperationId": value}, 400)
	}
	call[httpx.Error](h, "builder", "PATCH", endpoint, map[string]string{"lifecycleOperationId": "op-1", "displayName": "Changed"}, 400)
	linked := call[domain.App](h, "builder", "PATCH", endpoint, link, 200)
	require.Equal(t, "op-1", linked.LifecycleOperationID)
	require.Equal(t, app.DisplayName, linked.DisplayName)
	require.Equal(t, linked, call[domain.App](h, "builder", "PATCH", endpoint, link, 200))
	call[httpx.Error](h, "builder", "PATCH", endpoint, map[string]string{"lifecycleOperationId": "op-2"}, 409)
	second := call[domain.App](h, "builder", "POST", "/apps", input, 201)
	call[httpx.Error](h, "builder", "PATCH", "/apps/"+second.ID, link, 409)
	require.Empty(t, call[domain.App](h, "builder", "GET", "/apps/"+second.ID, nil, 200).LifecycleOperationID)
	require.Empty(t, call[domain.App](h, "editor", "GET", endpoint, nil, 200).LifecycleOperationID)
	call[httpx.Error](h, "editor", "POST", endpoint+"/bind", map[string]string{"stackId": "other", "appName": "other", "applicationId": "other"}, 403)
	call[domain.App](h, "editor", "PATCH", endpoint, map[string]any{"ownerIds": []string{other.ID}}, 200)
	call[httpx.Error](h, "builder", "PATCH", endpoint, link, 404)
	call[httpx.Error](h, "editor", "PATCH", endpoint, link, 403)
}

func TestLifecycleLinkRejectsUnknownForeignAndInconsistentReceipts(t *testing.T) {
	h := newHarness(t)
	input := map[string]string{"displayName": "Quotes"}
	foreign := call[domain.App](h, "editor", "POST", "/apps", input, 201)
	app := call[domain.App](h, "builder", "POST", "/apps", input, 201)
	endpoint := "/apps/" + app.ID
	call[httpx.Error](h, "builder", "PATCH", endpoint, map[string]string{"lifecycleOperationId": "op-1"}, 502)
	platform := newCreationEvidence(h, "quotes")
	// An owner of another Console draft cannot squat a Project member's ID.
	call[httpx.Error](h, "editor", "PATCH", "/apps/"+foreign.ID, platform.link(), 404)
	call[httpx.Error](h, "builder", "PATCH", endpoint, map[string]string{"lifecycleOperationId": "op-missing"}, 404)
	for _, fault := range []string{
		"operation id", "operation project", "operation type", "operation state",
		"operation resource", "operation link", "operation source", "retirement", "cancelled", "stale",
	} {
		platform.fault.Store(fault)
		call[httpx.Error](h, "builder", "PATCH", endpoint, platform.link(), 409)
	}
	require.Empty(t, call[domain.App](h, "builder", "GET", endpoint, nil, 200).LifecycleOperationID)
	platform.fault.Store("")
	linked := call[domain.App](h, "builder", "PATCH", endpoint, platform.link(), 200)
	require.Equal(t, "op-1", linked.LifecycleOperationID)
}

func TestLifecycleBindChecksStackBeforeSavingApplication(t *testing.T) {
	h := newHarness(t)
	platform := newCreationEvidence(h, "quotes-live")
	app := call[domain.App](h, "builder", "POST", "/apps", map[string]string{"displayName": "Quotes"}, 201)
	endpoint := "/apps/" + app.ID
	input := platform.binding()
	legacy := map[string]string{"stackId": input["stackId"], "appName": input["appName"]}
	// The Stack is readable, but neither variant may bind a personal app without a receipt.
	call[httpx.Error](h, "builder", "POST", endpoint+"/bind", legacy, 409)
	call[httpx.Error](h, "builder", "POST", endpoint+"/bind", input, 409)
	platform.fault.Store("pending")
	call[domain.App](h, "builder", "PATCH", endpoint, platform.link(), 200)
	call[httpx.Error](h, "builder", "POST", endpoint+"/bind", legacy, 400)
	for _, tc := range []struct {
		fault  string
		status int
	}{
		{"pending", 409}, {"expired", 404}, {"operation unavailable", 502}, {"operation state", 409},
		{"stack unavailable", 502}, {"stack project", 409}, {"stack application", 409}, {"stack name", 409},
		{"stack source", 409}, {"stack pending", 409}, {"app unavailable", 502}, {"app id", 409},
		{"app name", 409}, {"app project", 409}, {"app deleting", 409},
	} {
		platform.fault.Store(tc.fault)
		call[httpx.Error](h, "builder", "POST", endpoint+"/bind", input, tc.status)
	}
	platform.fault.Store("")
	for _, field := range []string{"stackId", "appName", "applicationId"} {
		mismatch := platform.binding()
		mismatch[field] = "different"
		call[httpx.Error](h, "builder", "POST", endpoint+"/bind", mismatch, 409)
	}
	unchanged := call[domain.App](h, "builder", "GET", endpoint, nil, 200)
	require.False(t, unchanged.Bound())
	require.Empty(t, unchanged.ApplicationID)
	require.Equal(t, "op-1", unchanged.LifecycleOperationID)
	bound := call[domain.App](h, "builder", "POST", endpoint+"/bind", input, 200)
	require.Equal(t, "app-quotes", bound.ApplicationID)
	require.Equal(t, "stack-quotes", *bound.StackID)
	require.Equal(t, "op-1", bound.LifecycleOperationID)
	call[httpx.Error](h, "builder", "PATCH", endpoint, platform.link(), 409)
	input["applicationId"] = "other"
	conflict := call[httpx.Error](h, "builder", "POST", endpoint+"/bind", input, 409)
	require.Equal(t, "already_bound", conflict.Code)
	mine := call[list[domain.App]](h, "builder", "GET", "/apps?scope=mine", nil, 200).Data
	require.Equal(t, []domain.App{bound}, mine)
}

func TestGroupedCreationCannotClaimAnUnverifiedApplication(t *testing.T) {
	h := newHarness(t)
	group := createTestGroup(h, "sales", nil)
	h.setMember(group.ID, h.directory.person("builder").ID, "member")
	app := call[domain.App](h, "builder", "POST", "/apps", map[string]string{"displayName": "Quotes", "groupId": group.ID}, 201)
	endpoint := "/apps/" + app.ID
	platform := newCreationEvidence(h, "quotes")
	call[httpx.Error](h, "builder", "POST", endpoint+"/bind", platform.binding(), 400)
	call[domain.App](h, "builder", "PATCH", endpoint, platform.link(), 200)
	server := h.server.Config.Handler.(*API)
	reader := server.authorityPlatform
	server.ConfigureConsoleAuthority(nil)
	call[httpx.Error](h, "builder", "POST", endpoint+"/bind", platform.binding(), 502)
	server.ConfigureConsoleAuthority(reader)
	platform.fault.Store("expired")
	call[httpx.Error](h, "builder", "POST", endpoint+"/bind", platform.binding(), 404)
	platform.fault.Store("")
	bound := call[domain.App](h, "builder", "POST", endpoint+"/bind", platform.binding(), 200)
	require.Equal(t, "app-quotes", bound.ApplicationID)
	require.Equal(t, group.ID, bound.ManagementGroupID)
}
