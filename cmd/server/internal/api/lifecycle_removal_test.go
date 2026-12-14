package api

import (
	"testing"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/appthrust/builder-console/cmd/server/internal/store"
	"github.com/stretchr/testify/require"
)

func TestLinkedDraftRemovalRequiresItsOwnCancelledReceipt(t *testing.T) {
	h := newHarness(t)
	platform := newCreationEvidence(h, "quotes")
	draft := call[domain.App](h, "builder", "POST", "/apps", map[string]string{"displayName": "Quotes"}, 201)
	path := "/apps/" + draft.ID
	platform.fault.Store("pending")
	call[domain.App](h, "builder", "PATCH", path, platform.link(), 200)
	call[httpx.Error](h, "builder", "DELETE", path+"?retirementOperationId=retire-1", nil, 400)
	for _, fault := range []string{"pending", "cancelling", "wrong cancellation", "expired", ""} {
		platform.fault.Store(fault)
		failure := call[httpx.Error](h, "builder", "DELETE", path, nil, 409)
		require.Equal(t, "conflict", failure.Code, fault)
	}
	platform.fault.Store("operation unavailable")
	failure := call[httpx.Error](h, "builder", "DELETE", path, nil, 502)
	require.Equal(t, "upstream_unavailable", failure.Code)
	platform.fault.Store("cancelled")
	// Console administrative authority does not confer the creator's receipt.
	call[httpx.Error](h, "admin", "DELETE", path, nil, 409)
	remaining := call[domain.App](h, "builder", "GET", path, nil, 200)
	require.Equal(t, "op-1", remaining.LifecycleOperationID)
	call[any](h, "builder", "DELETE", path, nil, 204)
	call[httpx.Error](h, "builder", "GET", path, nil, 404)
}

func TestLifecycleRemovalRequiresExactSuccessorRetirement(t *testing.T) {
	h := newHarness(t)
	platform := newCreationEvidence(h, "quotes")
	app := call[domain.App](h, "builder", "POST", "/apps", map[string]string{"displayName": "Quotes"}, 201)
	path := "/apps/" + app.ID
	call[domain.App](h, "builder", "PATCH", path, platform.link(), 200)
	call[domain.App](h, "builder", "POST", path+"/bind", platform.binding(), 200)
	successor := h.directory.person("editor")
	call[domain.App](h, "builder", "PATCH", path, map[string]any{"ownerIds": []string{app.CreatedBy.ID, successor.ID}}, 200)
	require.NoError(t, h.database.Do(t.Context(), true, func(tx *store.Tx) error {
		return tx.Exec(`INSERT INTO app_access_requests(id,app_id,requester_id,status,requested_at)
			VALUES('pending-before-retirement',$1,'requester','pending',now())`, app.ID)
	}))
	proof := path + "?retirementOperationId=retire-1"
	call[httpx.Error](h, "builder", "DELETE", proof, nil, 409)
	call[httpx.Error](h, "editor", "DELETE", path, nil, 409)
	for _, query := range []string{"", "../other", "retire-1&retirementOperationId=another"} {
		failure := call[httpx.Error](h, "editor", "DELETE", path+"?retirementOperationId="+query, nil, 400)
		require.Equal(t, "invalid_request", failure.Code)
	}
	for _, fault := range []string{"expired", "retire target", "retire stack", "retire project", "retire id", "detach", "deleting", "failed", "blockers", "missing plan"} {
		platform.fault.Store(fault)
		failure := call[httpx.Error](h, "editor", "DELETE", proof, nil, 409)
		require.Equal(t, "conflict", failure.Code, fault)
	}
	platform.fault.Store("unavailable")
	call[httpx.Error](h, "editor", "DELETE", proof, nil, 502)
	remaining := call[domain.App](h, "editor", "GET", path, nil, 200)
	require.Equal(t, "app-quotes", remaining.ApplicationID)
	require.Equal(t, "stack-quotes", *remaining.StackID)
	require.Empty(t, remaining.LifecycleOperationID)
	platform.fault.Store("")
	call[any](h, "editor", "DELETE", proof, nil, 204)
	call[httpx.Error](h, "builder", "GET", "/resolve?path="+app.CanonicalPath, nil, 404)
}

func TestLegacyGroupRemovalDoesNotRequireLifecycleAccess(t *testing.T) {
	h := newHarness(t)
	group := createTestGroup(h, "sales", nil)
	app := createDirectoryTestApp(h, group, "Quotes")
	path := "/apps/" + app.ID
	call[httpx.Error](h, "editor", "DELETE", path+"?retirementOperationId=retire-1", nil, 400)
	call[any](h, "editor", "DELETE", path, nil, 204)
}
