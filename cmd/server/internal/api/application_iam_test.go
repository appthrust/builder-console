package api

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/appthrust/builder-console/cmd/server/internal/store"
	"github.com/stretchr/testify/require"
)

func TestApplicationIAMRetiresOnlyMigratingConsoleAccess(t *testing.T) {
	h := newHarness(t)
	group := createTestGroup(h, "requests", nil)
	app := createRequestTestApp(h, group, "Migrating")
	other := createRequestTestApp(h, group, "Legacy")
	requestTestAccess(h, "requester", app, "pending", 201)
	requestTestAccess(h, "requester", other, "unrelated", 201)
	path := appRequestPath(app)
	records := call[[]domain.AppAccessRequest](h, "editor", "GET", path, nil, 200)
	require.Len(t, records, 1)
	write := func(query string) error {
		return h.database.Do(t.Context(), true, func(tx *store.Tx) error { return tx.Exec(query, app.ID) })
	}
	require.NoError(t, write(`UPDATE apps SET stack_id='stack-migrating' WHERE id=$1`))
	require.NoError(t, write(`UPDATE apps SET application_iam='frozen',application_iam_plan=repeat('a',64),
		application_iam_target='{"app":"app-migrating","target":{"applicationUid":"uid"}}' WHERE id=$1`))
	for _, mode := range []string{"frozen", "platform"} {
		if mode == "platform" {
			require.NoError(t, write(`UPDATE apps SET application_iam='platform' WHERE id=$1`))
		}
		got := call[domain.App](h, "editor", "GET", "/apps/"+app.ID, nil, 200)
		require.Equal(t, mode, got.ApplicationIAM)
		require.Equal(t, "app-migrating", got.ApplicationID)
		require.True(t, got.Permissions.Maintain)
		require.False(t, got.Permissions.Use)
		mine := call[myAccessRequestResponse](h, "requester", "GET", "/access-requests/mine?appName="+*app.AppName, nil, 200)
		require.False(t, mine.Exists)
		call[httpx.Error](h, "requester", "POST", "/access-requests", map[string]string{"appName": *app.AppName}, 404)
		call[httpx.Error](h, "editor", "GET", path, nil, 409)
		for _, decision := range []string{"approve", "decline"} {
			call[httpx.Error](h, "editor", "POST", path+"/"+records[0].ID+"/"+decision, nil, 409)
		}
		call[httpx.Error](h, "editor", "PATCH", "/apps/"+app.ID, map[string]any{"share": domain.SharePolicy{Scope: "company"}}, 409)
		pending := call[[]domain.AppAccessRequest](h, "editor", "GET", "/access-requests?status=pending", nil, 200)
		require.Len(t, pending, 1)
		require.Equal(t, other.ID, pending[0].AppID)
		for _, prefix := range []string{"/authz/", "/api/console/authz/"} {
			r := httptest.NewRequest(http.MethodGet, prefix+*app.AppName, nil)
			r.Header.Set("Authorization", "Bearer "+token("editor"))
			recorder := httptest.NewRecorder()
			h.server.Config.Handler.ServeHTTP(recorder, r)
			require.Equal(t, 403, recorder.Code)
			require.Empty(t, recorder.Header().Get("Location"))
		}
		for _, query := range []string{
			`UPDATE apps SET share_scope='company' WHERE id=$1`,
			`UPDATE apps SET application_iam='', application_iam_plan=NULL, application_iam_target=NULL WHERE id=$1`,
			`UPDATE app_access_requests SET status='approved', decided_at=now() WHERE app_id=$1`,
			`INSERT INTO app_access_requests(id,app_id,requester_id,status) VALUES('late',$1,'other','pending')`,
			`DELETE FROM app_owners WHERE app_id=$1`,
		} {
			var conflict *httpx.Error
			require.ErrorAs(t, write(query), &conflict)
			require.Equal(t, 409, conflict.Status)
		}
		if mode == "frozen" {
			call[httpx.Error](h, "editor", "DELETE", "/apps/"+app.ID, nil, 409)
		}
	}
	call[any](h, "editor", "DELETE", "/apps/"+app.ID, nil, 204)
	requestTestAccess(h, "other", other, "still writable", 201)
}
