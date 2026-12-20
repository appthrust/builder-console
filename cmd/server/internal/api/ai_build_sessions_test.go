package api

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/appthrust/builder-console/cmd/server/internal/buildsession"
	"github.com/stretchr/testify/require"
)

func TestBuildScopedPlanningUsesOnlyPlatformEngine(t *testing.T) {
	f := buildHTTPHarness(t)
	const base = "/api/console/v1/build-sessions"
	r := httptest.NewRequest("GET", "/config", nil)
	r.Header.Set("Authorization", f.bearer)
	require.True(t, f.api.NewAppConversation(r))
	f.scopedCreator = true
	require.False(t, f.api.NewAppConversation(r))
	f.call(t, "POST", base, "create", "", `{"kind":"new-app","groupId":"group-builders","intent":"Track requests","locale":"en"}`, "BuildError", 403)
	f.draft.ID, f.draft.ProjectID, f.draft.Kind, f.draft.ScopedAI = "draft", "project", "creation", true
	f.draft.OwnerIdentity.Issuer, f.draft.OwnerIdentity.Subject = "issuer", "editor"
	w := f.call(t, "GET", base+"/resolve?draftId=draft", "", "", "", "BuildResolve", 200)
	require.JSONEq(t, `{"engine":"platform-v1","draftId":"draft"}`, w.Body.String())
	for _, method := range f.methods {
		require.True(t, strings.HasPrefix(method, "GET "), method)
		require.NotContains(t, method, "/dev-workspaces")
	}
	f.scopedCreator = false
	require.True(t, f.api.NewAppConversation(r))
}

func TestBuildResolvePrivatePlanningWithCreationOnly(t *testing.T) {
	f := buildHTTPHarness(t)
	f.scopedCreator = true
	const resolve = buildSessionsPath + "/resolve?draftId=draft"
	links := f.api.links
	f.api.links = nil
	f.draft = buildsession.Draft{
		ID: "draft", ProjectID: "project", OwnerIdentity: buildsession.Owner{Issuer: "issuer", Subject: "editor"},
		DraftRoute: buildsession.DraftRoute{PlanningOnly: true},
	}
	for _, kind := range []string{"", "creation"} {
		f.draft.Kind = kind
		w := f.call(t, "GET", resolve, "", "", "", "BuildResolve", 200)
		require.JSONEq(t, `{"engine":"platform-v1","draftId":"draft"}`, w.Body.String())
	}
	for _, field := range []*string{&f.draft.OwnerIdentity.Issuer, &f.draft.OwnerIdentity.Subject, &f.draft.ProjectID, &f.draft.ID} {
		original := *field
		*field = "other"
		f.call(t, "GET", resolve, "", "", "", "BuildError", 404)
		*field = original
	}
	f.draftStatus = 403
	f.call(t, "GET", resolve, "", "", "", "BuildError", 404)
	f.draftStatus = 0
	f.api.links = links
	for _, route := range []buildsession.DraftRoute{
		{PlanningOnly: true, ScopedAI: true},
		{PlanningOnly: true, Kind: "improvement", CreatedStackID: "quotes"},
		{PlanningOnly: true, CreatedApplicationID: "quotes"},
		{PlanningOnly: true, DevWorkspaceID: "workspace"},
		{ScopedAI: true, Kind: "unknown"},
	} {
		f.draft.DraftRoute = route
		f.call(t, "GET", resolve, "", "", "", "BuildError", 503)
	}
	for _, method := range f.methods {
		require.Equal(t, "GET /api/v1/projects/project/application-drafts/draft", method)
	}

	// Implementation returns to the regular scoped creation path. It checks
	// Directory, but neither form of the creation kind needs legacy access.
	f.draft.DraftRoute = buildsession.DraftRoute{ScopedAI: true}
	for _, kind := range []string{"", "creation"} {
		f.draft.Kind = kind
		w := f.call(t, "GET", resolve, "", "", "", "BuildResolve", 200)
		require.JSONEq(t, `{"engine":"platform-v1","draftId":"draft"}`, w.Body.String())
	}
	f.draft.ScopedAI = false
	f.call(t, "GET", resolve, "", "", "", "BuildError", 403)
}

func TestBuildCachedContentRequiresCurrentDraft(t *testing.T) {
	f := buildHTTPHarness(t)
	const base = "/api/console/v1/build-sessions"
	const body = `{"kind":"new-app","groupId":"group-builders","intent":"Private request","locale":"en"}`
	created := sessionBody(t, f.call(t, "POST", base, "start", "", body, "BuildSession", 202))
	path := base + "/" + created.ID
	get := func() BuildSession { return sessionBody(t, f.call(t, "GET", path, "", "", "", "BuildSession", 200)) }
	for _, key := range []string{"workspace", "open"} {
		f.call(t, "POST", path+"/advance", key, fmt.Sprintf(`"bs-%d"`, get().Version), `{}`, "BuildSession", 202)
	}
	session := get()
	require.NotNil(t, session.ActiveTurnID)
	turn := path + "/turns/" + *session.ActiveTurnID
	f.call(t, "GET", turn, "", "", "", "BuildTurn", 200)
	f.created = true
	session = get()
	require.Equal(t, "created", session.Lifecycle)
	etag := fmt.Sprintf(`"bs-%d"`, session.Version)
	before := len(f.methods)
	f.draftStatus = 404
	for _, endpoint := range []string{path, path + "/turns", turn, path + "/spec-revisions/0", base + "/resolve?draftId=draft"} {
		w := f.call(t, "GET", endpoint, "", "", "", "BuildError", 404)
		require.NotContains(t, w.Body.String(), "Private request")
	}
	w := f.call(t, "GET", base, "", "", "", "BuildSessionList", 200)
	require.JSONEq(t, `{"items":[]}`, w.Body.String())
	f.call(t, "POST", base, "start", "", body, "BuildError", 403)
	f.call(t, "POST", path+"/advance", "open", etag, `{}`, "BuildError", 403)
	f.call(t, "POST", path+"/archive", "archive", etag, `{}`, "BuildError", 403)
	f.draftStatus = 503
	f.call(t, "GET", path, "", "", "", "BuildError", 503)
	f.call(t, "GET", base, "", "", "", "BuildError", 503)
	f.draftStatus = 0
	f.draft.OwnerIdentity.Subject = "another"
	f.call(t, "GET", path, "", "", "", "BuildError", 404)
	for _, method := range f.methods[before:] {
		require.True(t, strings.HasPrefix(method, "GET "), method)
		require.NotContains(t, method, "/dev-workspaces")
	}
	f.draft.OwnerIdentity.Subject = "editor"
	require.Equal(t, session.Version, get().Version)
}
