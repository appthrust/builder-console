package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/appserver-go/appserver/link"
	platform "github.com/appthrust/appserver-go/appserver/platformclient"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/stretchr/testify/require"
)

func TestCreateAppByProjectAction(t *testing.T) {
	h := newHarness(t)
	group := createTestGroup(h, "sales", nil)
	for _, subject := range []string{"builder", "reader", "nonmember"} {
		h.setMember(group.ID, h.directory.person(subject).ID, "member")
	}
	me := call[meResponse](h, "builder", "GET", "/me", nil, 200)
	require.True(t, me.CanCreateApps)
	require.False(t, me.IsConsoleAdmin)
	for _, share := range []domain.SharePolicy{
		{Scope: "private"},
		{Scope: "group", GroupIDs: []string{group.ID}},
		{Scope: "company"},
	} {
		app := call[domain.App](h, "builder", "POST", "/apps", map[string]any{
			"displayName": "Quotes " + share.Scope, "groupId": group.ID, "share": share,
		}, 201)
		require.Equal(t, share.Scope, app.Share.Scope)
		require.True(t, app.OwnedBy(me.Person.ID))
		require.True(t, app.Permissions.Maintain)
	}
	for _, tc := range []struct{ subject, scope, code string }{
		{"builder", "public", "forbidden"},
		{"reader", "private", "forbidden"},
		{"nonmember", "private", "not_project_member"},
	} {
		failure := call[httpx.Error](h, tc.subject, "POST", "/apps", map[string]any{
			"displayName": "Estimates", "groupId": group.ID, "share": domain.SharePolicy{Scope: tc.scope},
		}, 403)
		require.Equal(t, tc.code, failure.Code)
	}
}

func TestApplicationCreatorProposesOnlyWithinContributionScope(t *testing.T) {
	h := newHarness(t)
	group := createTestGroup(h, "sales", nil)
	app := createRequestTestApp(h, group, "Quotes")
	path := "/apps/" + app.ID
	call[domain.App](h, "editor", "POST", path+"/bind", map[string]string{"stackId": "quotes", "appName": "quotes"}, 200)
	// Project authority selects the legacy contribution path even when the
	// caller also has scoped improvement authority.
	ai := &aiPlatform{legacy: true, scoped: true}
	installAIPlatform(t, h.server.Config.Handler.(*API), ai)
	proxy := WithConsoleAuthority(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var draft struct{ Reviewers []string }
		require.NoError(t, json.NewDecoder(r.Body).Decode(&draft))
		require.Equal(t, []string{"editor"}, draft.Reviewers)
		w.WriteHeader(http.StatusCreated)
	}), "pj-test", func() *API { return h.server.Config.Handler.(*API) })
	propose := func(status int) {
		t.Helper()
		r := httptest.NewRequest("POST", "/api/v1/projects/pj-test/application-drafts", strings.NewReader(`{"kind":"improvement","applicationStackId":"quotes","intent":"Filter quotes"}`))
		r.Header.Set("Authorization", "Bearer "+token("builder"))
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, r)
		require.Equal(t, status, w.Code, w.Body.String())
	}
	call[domain.App](h, "editor", "PATCH", path, map[string]any{
		"share": domain.SharePolicy{Scope: "company"}, "contribution": domain.ContributionPolicy{Scope: "group"},
	}, 200)
	propose(403) // Visible, but not in the app's group.
	h.setMember(group.ID, h.directory.person("builder").ID, "member")
	propose(201) // Group contributions do not require Maintain.
	call[domain.App](h, "editor", "PATCH", path, map[string]any{"contribution": domain.ContributionPolicy{Scope: "off"}}, 200)
	propose(403)
	call[domain.App](h, "editor", "PATCH", path, map[string]any{
		"share": domain.SharePolicy{Scope: "private"}, "contribution": domain.ContributionPolicy{Scope: "company"},
	}, 200)
	propose(403) // Company-wide contributions do not grant visibility.
}

func TestApplicationCreatorToolEditLinkRequiresVisibility(t *testing.T) {
	h := newHarness(t)
	group := createTestGroup(h, "sales", nil)
	app := createRequestTestApp(h, group, "Quotes")
	path := "/apps/" + app.ID
	tools := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		httpx.WriteJSON(w, 200, map[string]any{"items": []any{}})
	}))
	defer tools.Close()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		httpx.WriteJSON(w, 200, map[string]any{"links": []any{
			map[string]any{"definitionId": "tool-builder", "state": link.StateReady, "internalUrl": tools.URL, "publicUrl": "https://tools.test/"},
			map[string]any{"definitionId": "directory", "state": link.StateReady, "internalUrl": h.directory.server.URL, "publicUrl": "https://directory.example.test"},
		}})
	}))
	defer upstream.Close()
	a := h.server.Config.Handler.(*API)
	a.links = link.NewClient(link.NewResolver(platform.New(upstream.URL, "pj-test"), "builder-console", nil, nil), nil)
	call[httpx.Error](h, "builder", "GET", path+"/tools", nil, 404)
	call[domain.App](h, "editor", "PATCH", path, map[string]any{"share": domain.SharePolicy{Scope: "company"}}, 200)
	creator := call[appToolsResponse](h, "builder", "GET", path+"/tools", nil, 200)
	require.Equal(t, "https://tools.test/edit", creator.EditURL)
	reader := call[appToolsResponse](h, "reader", "GET", path+"/tools", nil, 200)
	require.True(t, reader.Available)
	require.Empty(t, reader.EditURL)
}
