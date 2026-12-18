package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/builder-console/cmd/server/internal/buildsession"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/stretchr/testify/require"
)

const aiPrefix = "/api/v1/projects/pj-test/"

type aiPlatform struct {
	legacy, scoped, unavailable bool
	documents                   map[string]string
}

func installAIPlatform(t *testing.T, a *API, ai *aiPlatform) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || !strings.HasPrefix(r.URL.Path, aiPrefix) || r.Header.Get("Authorization") == "" || r.Header.Get("Cookie") != "" {
			t.Errorf("unexpected Platform request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(400)
			return
		}
		if ai.unavailable {
			w.WriteHeader(503)
			return
		}
		path := strings.TrimPrefix(r.URL.Path, aiPrefix)
		switch path {
		case "access":
			roles, actions := []string{"Viewer"}, []string{"project.read", "application.create"}
			if ai.legacy {
				roles = []string{"Editor"}
				actions = append(actions, "project.application.write")
			}
			httpx.WriteJSON(w, 200, map[string]any{"projectId": "pj-test", "member": true, "roles": roles, "actions": actions})
		case "application-drafts/capabilities":
			if r.URL.Query().Get("stackID") != "quotes" {
				t.Errorf("unexpected capability target %s", r.URL.RawQuery)
			}
			httpx.WriteJSON(w, 200, map[string]bool{"canCreate": true, "canImprove": ai.scoped, "canProposeLegacy": ai.legacy})
		default:
			body, ok := ai.documents[path]
			if !ok {
				w.WriteHeader(404)
				return
			}
			w.Header().Set("ETag", `"live"`)
			_, _ = w.Write([]byte(body))
		}
	}))
	t.Cleanup(server.Close)
	client, err := buildsession.NewClient(server.URL, "pj-test", nil)
	require.NoError(t, err)
	a.ConfigureConsoleAuthority(client)
}

func TestAIProxyRejectsAmbiguousDraftBodies(t *testing.T) {
	proxy := WithConsoleAuthority(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Fatal("ambiguous body reached the Platform")
	}), "pj-test", func() *API { return nil })
	for _, body := range []string{
		`{"Kind":"improvement","applicationStackId":"quotes"}`,
		`{"kind":"improvement","kind":null,"applicationStackId":"quotes"}`,
		`{"kind":"improvement","applicationStackId":"quotes","applicationStackID":"other"}`,
		`{"kind":"improvement","applicationStackId":"quotes","Reviewers":["other"]}`,
		`{"kind":"improvement","applicationStackId":"quotes"} {}`,
	} {
		r := httptest.NewRequest("POST", aiPrefix+"%61pplication-drafts", strings.NewReader(body))
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, r)
		require.Equal(t, 400, w.Code, body)
	}
}

func TestAIProxyOnlyExactCancellationBypassesContentReads(t *testing.T) {
	for _, tc := range []struct {
		method, suffix string
		want           int
	}{
		{"POST", "/implementation-runs/run/cancel", 204},
		{"POST", "/implementation-runs/run/cancel/other", 503},
		{"POST", "/implementation-runs/run", 503},
		{"GET", "/implementation-runs/run/cancel", 503},
		{"GET", "", 503},
	} {
		proxy := WithConsoleAuthority(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNoContent)
		}), "pj-test", func() *API { return nil })
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, httptest.NewRequest(tc.method, aiPrefix+"application-drafts/draft"+tc.suffix, nil))
		require.Equal(t, tc.want, w.Code)
		if w.Code == 204 {
			require.Empty(t, w.Body.Bytes())
		}
	}
}

func TestAIProxyScopedAccessAndRevocation(t *testing.T) {
	h := newHarness(t)
	group := createTestGroup(h, "sales", nil)
	app := createRequestTestApp(h, group, "Quotes")
	path := "/apps/" + app.ID
	call[domain.App](h, "editor", "POST", path+"/bind", map[string]string{"stackId": "quotes", "appName": "quotes"}, 200)
	h.setMember(group.ID, h.directory.person("builder").ID, "member")
	call[domain.App](h, "editor", "PATCH", path, map[string]any{"share": domain.SharePolicy{Scope: "company"}, "contribution": domain.ContributionPolicy{Scope: "group"}}, 200)
	const draft = `{"id":"scoped","projectId":"pj-test","scopedAI":true,"kind":"improvement","createdApplicationStackId":"quotes","intent":"private conversation"}`
	const legacy = `{"id":"legacy","projectId":"pj-test","kind":"improvement","createdApplicationStackId":"quotes"}`
	const proposal = `{"id":"proposal","projectId":"pj-test","scopedAI":true,"originDraftId":"scoped","proposer":"editor","description":"private proposal"}`
	const workspace = `{"id":"workspace","projectId":"pj-test","scopedAI":true,"scopedAIPurpose":"Improvement","applicationStackId":"quotes","phase":"Ready"}`
	ai := &aiPlatform{scoped: true, documents: map[string]string{
		"application-drafts/scoped":        draft,
		"application-drafts/legacy":        legacy,
		"application-drafts":               `{"data":[` + draft + `,` + legacy + `],"meta":{"total":2}}`,
		"source-change-proposals/proposal": proposal,
		"source-change-proposals":          `{"data":[` + proposal + `],"meta":{"total":1}}`,
		"dev-workspaces/workspace":         workspace,
		"dev-workspace-operations":         `{"data":[{"workspaceId":"workspace","scopedAI":true,"scopedAIPurpose":"Improvement","applicationStackId":"quotes","reason":"private history"}],"meta":{"total":1}}`,
		"dev-workspaces":                   `{"data":[` + workspace + `],"meta":{"total":1},"idleAfter":"168h0m0s","summary":{"total":1,"active":1}}`,
	}}
	a := h.server.Config.Handler.(*API)
	installAIPlatform(t, a, ai)
	forwarded := 0
	proxy := WithConsoleAuthority(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded++
		if r.URL.Path == aiPrefix+"application-drafts" {
			require.Empty(t, r.Header.Get(buildsession.RequireLegacyHeader))
			var input struct{ Reviewers []string }
			require.NoError(t, json.NewDecoder(r.Body).Decode(&input))
			require.Empty(t, input.Reviewers, "neither the caller nor a browser-supplied reviewer is a fallback approver")
		}
		w.WriteHeader(204)
	}), "pj-test", func() *API { return a })
	request := func(subject, method, suffix string, status int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, aiPrefix+suffix, strings.NewReader(`{"kind":"improvement","applicationStackId":"quotes","reviewers":["attacker"]}`))
		r.Header.Set("Authorization", "Bearer "+token(subject))
		r.Header.Set("Cookie", "do-not-forward")
		r.Header.Set(buildsession.RequireLegacyHeader, "true")
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, r)
		require.Equal(t, status, w.Code, "%s: %s", suffix, w.Body.String())
		require.Equal(t, "no-store", w.Header().Get("Cache-Control"))
		if status >= 400 {
			require.NotContains(t, w.Body.String(), "private")
		}
		return w
	}
	request("editor", "POST", "application-drafts", 204)
	request("builder", "POST", "application-drafts", 403)
	ai.scoped = false
	request("editor", "POST", "application-drafts", 403)
	ai.scoped = true
	w := request("editor", "GET", "application-drafts/scoped", 200)
	require.Equal(t, `"live"`, w.Header().Get("ETag"))
	require.JSONEq(t, draft, w.Body.String())
	request("editor", "POST", "application-drafts/scoped/conversation-turns", 204)
	request("editor", "GET", "dev-workspaces/workspace/preview", 204)
	request("editor", "POST", "source-change-proposals/proposal/submit", 204)
	require.Equal(t, 4, forwarded)

	// Promotion to Project Editor must not change the route of old work.
	ai.legacy = true
	// A Connection token must not let the reverse proxy remove the
	// legacy-only precondition between Console and Platform.
	r := httptest.NewRequest("POST", aiPrefix+"application-drafts", strings.NewReader(`{"kind":"improvement","applicationStackId":"quotes"}`))
	r.Header.Set("Authorization", "Bearer "+token("builder"))
	r.Header.Set("Connection", "keep-alive, x-appthrust-require-legacy")
	rejected := httptest.NewRecorder()
	proxy.ServeHTTP(rejected, r)
	require.Equal(t, 400, rejected.Code)
	call[domain.App](h, "editor", "PATCH", path, map[string]any{"ownerIds": []string{h.directory.person("builder").ID}}, 200)
	for _, suffix := range []string{"application-drafts/scoped", "dev-workspaces/workspace/preview", "source-change-proposals/proposal/diff"} {
		request("editor", "GET", suffix, 404)
	}
	for _, suffix := range []string{"application-drafts/scoped/conversation-turns", "source-change-proposals/proposal/submit", "source-change-proposals/proposal/withdraw"} {
		request("editor", "POST", suffix, 403)
	}
	for _, collection := range []string{"application-drafts", "source-change-proposals", "dev-workspaces", "dev-workspace-operations"} {
		w := request("editor", "GET", collection, 200)
		require.NotContains(t, w.Body.String(), "private")
		require.NotContains(t, w.Body.String(), "scopedAI")
		require.Empty(t, w.Header().Get("ETag"))
		if collection == "application-drafts" {
			require.JSONEq(t, `{"data":[`+legacy+`],"meta":{"total":1}}`, w.Body.String())
		}
		if collection == "dev-workspaces" {
			require.Contains(t, w.Body.String(), `"active":0`)
		}
	}
	require.Equal(t, 4, forwarded)
	request("editor", "GET", "application-drafts/legacy", 200)
	request("reviewer", "GET", "source-change-proposals/proposal/diff", 204)
	request("reviewer", "POST", "source-change-proposals/proposal/decisions", 204)
	ai.unavailable = true
	request("editor", "GET", "application-drafts/scoped", 503)
	request("editor", "POST", "application-drafts", 503)
	require.Equal(t, 6, forwarded)
}
