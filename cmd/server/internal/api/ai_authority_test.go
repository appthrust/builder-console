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
	denied                      map[string]bool
	bearer                      string
}

func installAIPlatform(t *testing.T, a *API, ai *aiPlatform) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || !strings.HasPrefix(r.URL.Path, aiPrefix) || r.Header.Get("Authorization") == "" || r.Header.Get("Cookie") != "" {
			t.Errorf("unexpected Platform request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(400)
			return
		}
		if ai.bearer != "" && ai.bearer != r.Header.Get("Authorization") {
			t.Error("Platform request did not use the caller's exact credential")
			w.WriteHeader(401)
			return
		}
		if ai.unavailable {
			w.WriteHeader(503)
			return
		}
		path := strings.TrimPrefix(r.URL.Path, aiPrefix)
		if ai.denied[path] {
			httpx.WriteJSON(w, 403, map[string]any{"error": map[string]string{"code": "forbidden", "message": "private denial"}})
			return
		}
		switch path {
		case "access":
			roles, actions := []string{"Viewer"}, []string{"project.read", "application.create"}
			if ai.legacy {
				roles = []string{"Editor"}
				actions = append(actions, "project.application.write")
			}
			httpx.WriteJSON(w, 200, map[string]any{"projectId": "pj-test", "member": true, "roles": roles, "actions": actions})
		case "application-drafts/capabilities":
			if r.URL.RawQuery != "stackID=quotes" {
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

func TestAIProxyRejectsHopByHopDraftPreconditions(t *testing.T) {
	proxy := WithConsoleAuthority(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Fatal("an unfenced write reached the Platform")
	}), "pj-test", func() *API { return nil })
	for _, field := range []string{"iF-mAtCh", "IDEMPOTENCY-KEY"} {
		r := httptest.NewRequest("POST", aiPrefix+"application-drafts/draft/conversation-turns", nil)
		r.Header.Set("If-Match", `"approved"`)
		r.Header.Set("Idempotency-Key", "approved-turn")
		r.Header.Add("Connection", "keep-alive")
		r.Header.Add("Connection", "te, "+field)
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, r)
		require.Equal(t, 400, w.Code)
	}
}

func TestAIProxyOnlyExactCancellationBypassesContentReads(t *testing.T) {
	for _, tc := range []struct {
		method, suffix string
		want           int
	}{
		{"POST", "/implementation-runs/run/cancel", 204},
		{"POST", "/implementation-runs/run/cancel/other", 503},
		{"POST", "/implementation-runs/run/cancel/", 503},
		{"POST", "/implementation-runs//cancel", 503},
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
	const draft = `{"id":"scoped","projectId":"pj-test","scopedAI":true,"kind":"improvement","createdApplicationStackId":"quotes","createdApplicationId":"quotes-app","ownerIdentity":{"issuer":"issuer","subject":"builder"},"intent":"private conversation"}`
	const legacy = `{"id":"legacy","projectId":"pj-test","kind":"improvement","createdApplicationStackId":"quotes"}`
	const proposal = `{"id":"proposal","projectId":"pj-test","applicationId":"quotes-app","scopedAI":true,"originDraftId":"scoped","origin":{"kind":"ApplicationDraft","name":"scoped"},"proposer":"builder","reviewers":["reviewer"],"description":"private proposal"}`
	const workspace = `{"id":"workspace","projectId":"pj-test","ownerUserId":"builder","scopedAI":true,"scopedAIPurpose":"Improvement","applicationStackId":"quotes","phase":"Ready"}`
	ai := &aiPlatform{scoped: true, documents: map[string]string{
		"application-drafts/scoped":        draft,
		"application-drafts/legacy":        legacy,
		"application-drafts":               `{"data":[` + draft + `,` + legacy + `],"meta":{"total":2}}`,
		"source-change-proposals/proposal": proposal,
		"source-change-proposals":          `{"data":[` + proposal + `],"meta":{"total":1}}`,
		"dev-workspaces/workspace":         workspace,
		"dev-workspace-operations":         `{"data":[{"id":"operation","workspaceId":"workspace","scopedAI":true,"scopedAIPurpose":"Improvement","applicationStackId":"quotes","reason":"private history"}],"meta":{"total":1}}`,
		"dev-workspaces":                   `{"data":[` + workspace + `],"meta":{"total":1},"idleAfter":"168h0m0s","summary":{"total":1,"active":1}}`,
	}}
	a := h.server.Config.Handler.(*API)
	installAIPlatform(t, a, ai)
	forwarded := 0
	proxy := WithConsoleAuthority(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded++
		require.Equal(t, ai.bearer, r.Header.Get("Authorization"))
		if r.URL.Path == aiPrefix+"application-drafts" {
			var input map[string]json.RawMessage
			require.NoError(t, json.NewDecoder(r.Body).Decode(&input))
			require.JSONEq(t, `"quotes"`, string(input["applicationStackId"]))
			if ai.legacy {
				require.Equal(t, []string{"true"}, r.Header.Values(buildsession.RequireLegacyHeader))
				require.JSONEq(t, `["editor"]`, string(input["reviewers"]))
			} else {
				require.Equal(t, []string{"false"}, r.Header.Values(buildsession.RequireLegacyHeader))
				require.NotContains(t, input, "reviewers", "only Platform discovers scoped reviewers")
			}
		}
		w.WriteHeader(204)
	}), "pj-test", func() *API { return a })
	request := func(subject, method, suffix string, status int) *httptest.ResponseRecorder {
		t.Helper()
		before := forwarded
		ai.bearer = buildBearer(subject)
		r := httptest.NewRequest(method, aiPrefix+suffix, strings.NewReader(`{"kind":"improvement","applicationStackId":"quotes","intent":"Filter quotes","reviewers":["attacker"]}`))
		r.Header.Set("Authorization", ai.bearer)
		r.Header.Set("Cookie", "do-not-forward")
		r.Header.Add(buildsession.RequireLegacyHeader, "false")
		r.Header.Add(buildsession.RequireLegacyHeader, "true")
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, r)
		require.Equal(t, status, w.Code, "%s: %s", suffix, w.Body.String())
		require.Equal(t, "no-store", w.Header().Get("Cache-Control"))
		if status >= 400 {
			require.NotContains(t, w.Body.String(), "private")
			require.Empty(t, w.Header().Get("ETag"))
		}
		if status == 204 {
			require.Equal(t, before+1, forwarded)
			require.Empty(t, w.Body.Bytes())
		} else {
			require.Equal(t, before, forwarded)
		}
		return w
	}

	// No matching Console app, no owner candidates and no Directory.
	h.directory.down.Store(true)
	request("builder", "POST", "application-drafts", 204)
	h.directory.down.Store(false)
	call[domain.App](h, "editor", "POST", path+"/bind", map[string]string{"stackId": "quotes", "appName": "quotes"}, 200)
	// Compare the Console owner and an outsider to this private app.
	request("editor", "POST", "application-drafts", 204)
	request("builder", "POST", "application-drafts", 204)
	ai.scoped = false
	request("editor", "POST", "application-drafts", 403)
	request("builder", "POST", "application-drafts", 403)
	ai.scoped = true

	// A simultaneous legacy grant must not bypass contribution policy or
	// change the route of an existing scoped draft.
	ai.legacy = true
	request("builder", "POST", "application-drafts", 403)
	request("editor", "POST", "application-drafts", 204)
	for _, legacy := range []bool{false, true} {
		ai.legacy = legacy
		before := forwarded
		r := httptest.NewRequest("POST", aiPrefix+"application-drafts", strings.NewReader(`{"kind":"improvement","applicationStackId":"quotes"}`))
		r.Header.Set("Authorization", ai.bearer)
		r.Header.Add("Connection", "keep-alive")
		r.Header.Add("Connection", "te, x-appthrust-require-legacy")
		rejected := httptest.NewRecorder()
		proxy.ServeHTTP(rejected, r)
		require.Equal(t, 400, rejected.Code)
		require.Equal(t, before, forwarded)
	}

	h.directory.down.Store(true)
	w := request("builder", "GET", "application-drafts/scoped", 200)
	require.Equal(t, `"live"`, w.Header().Get("ETag"))
	require.JSONEq(t, draft, w.Body.String())
	request("builder", "POST", "application-drafts/scoped/conversation-turns", 204)
	request("builder", "GET", "dev-workspaces/workspace/preview", 204)
	request("builder", "POST", "source-change-proposals/proposal/submit", 204)
	collections := []string{"application-drafts", "source-change-proposals", "dev-workspaces", "dev-workspace-operations"}
	for _, collection := range collections {
		w := request("builder", "GET", collection, 200)
		require.JSONEq(t, ai.documents[collection], w.Body.String())
		require.Empty(t, w.Header().Get("ETag"))
	}

	// Neither a Console owner nor a reviewer can read the private conversation.
	request("editor", "GET", "application-drafts/scoped", 404)
	request("reviewer", "GET", "application-drafts", 404)
	request("reviewer", "GET", "dev-workspaces/workspace/preview", 404)
	request("editor", "GET", "source-change-proposals/proposal/diff", 404)
	request("reviewer", "GET", "source-change-proposals/proposal/diff", 204)
	request("reviewer", "POST", "source-change-proposals/proposal/withdraw", 403)
	request("reviewer", "POST", "source-change-proposals/proposal/decisions", 204)
	ai.documents["application-drafts/scoped"] = strings.Replace(draft, `"issuer":"issuer"`, `"issuer":"foreign"`, 1)
	request("builder", "POST", "application-drafts/scoped/conversation-turns", 403)
	ai.documents["application-drafts/scoped"] = draft
	ai.documents["source-change-proposals/proposal"] = strings.Replace(proposal, `"name":"scoped"`, `"name":"stale"`, 1)
	request("builder", "GET", "source-change-proposals/proposal", 503)
	request("builder", "POST", "source-change-proposals/proposal/submit", 503)
	ai.documents["source-change-proposals/proposal"] = proposal

	// Live Platform reads, not grant hints, Console ownership, or the old
	// Project role, decide whether an existing resource is still accessible.
	h.directory.down.Store(false)
	call[domain.App](h, "editor", "PATCH", path, map[string]any{"ownerIds": []string{h.directory.person("builder").ID}}, 200)
	ai.denied = map[string]bool{"application-drafts/scoped": true, "dev-workspaces/workspace": true, "source-change-proposals/proposal": true}
	for _, suffix := range []string{"application-drafts/scoped", "dev-workspaces/workspace/preview", "source-change-proposals/proposal/diff"} {
		request("builder", "GET", suffix, 404)
	}
	for _, suffix := range []string{"application-drafts/scoped/conversation-turns", "source-change-proposals/proposal/submit", "source-change-proposals/proposal/withdraw"} {
		request("builder", "POST", suffix, 403)
	}
	request("builder", "POST", "application-drafts/scoped/implementation-runs/run/cancel", 204)
	request("builder", "POST", "application-drafts/scoped/implementation-runs/run/cancel/other", 403)
	ai.documents["application-drafts"] = `{"data":[` + legacy + `],"meta":{"total":1}}`
	ai.documents["source-change-proposals"] = `{"data":[],"meta":{"total":0}}`
	ai.documents["dev-workspaces"] = `{"data":[],"meta":{"total":0},"idleAfter":"168h0m0s","summary":{"total":0,"active":0}}`
	ai.documents["dev-workspace-operations"] = `{"data":[],"meta":{"total":0}}`
	for _, collection := range collections {
		w := request("builder", "GET", collection, 200)
		require.JSONEq(t, ai.documents[collection], w.Body.String())
		require.NotContains(t, w.Body.String(), "private")
	}
	request("builder", "GET", "application-drafts/legacy", 200)
	ai.unavailable = true
	request("builder", "GET", "application-drafts/scoped", 503)
	request("builder", "POST", "application-drafts", 503)
}
