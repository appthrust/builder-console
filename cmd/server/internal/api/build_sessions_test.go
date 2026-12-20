package api

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/appserver-go/appserver/identity"
	"github.com/appthrust/appserver-go/appserver/pgstore/testutil"
	"github.com/appthrust/builder-console/cmd/server/internal/buildsession"
	"github.com/appthrust/builder-console/cmd/server/internal/conversation/prompts"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/appthrust/builder-console/cmd/server/internal/store"
	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/stretchr/testify/require"
)

func buildBearer(subject string) string {
	claims, _ := json.Marshal(map[string]string{"iss": "issuer", "sub": subject, "email": subject + "@example.test"})
	return "Bearer " + base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none"}`)) + "." + base64.RawURLEncoding.EncodeToString(claims) + "."
}

type buildHTTPFixture struct {
	api             *API
	service         *buildsession.Service
	directory       *fakeDirectory
	bearer          string
	methods         []string
	created         bool
	missingETag     bool
	accessDenied    bool
	draftStatus     int
	scopedCreator   bool
	publishConflict bool
	retryStatus     int
	retryAfter      string
	draft           buildsession.Draft
	turns           map[string]buildsession.AgentTurn
	artifacts       map[string]buildsession.Artifact
}

func buildHTTPHarness(t *testing.T) *buildHTTPFixture {
	database, _ := testutil.Database(t, store.Open)
	f := &buildHTTPFixture{bearer: buildBearer("editor"), directory: newFakeDirectory(t), turns: map[string]buildsession.AgentTurn{}, artifacts: map[string]buildsession.Artifact{}}
	person := f.directory.person("editor")
	group := f.directory.addGroup("builders", nil)
	f.directory.memberships = append(f.directory.memberships, domain.Membership{GroupID: group.ID, Person: person, Role: "member"})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, f.bearer, r.Header.Get("Authorization"))
		require.Empty(t, r.Header.Get("Cookie"))
		f.methods = append(f.methods, r.Method+" "+r.URL.Path)
		write := func(status int, value any) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			require.NoError(t, json.NewEncoder(w).Encode(value))
		}
		path := strings.TrimPrefix(r.URL.Path, "/api/v1/projects/project")
		switch {
		case path == "/application-drafts/missing":
			write(404, map[string]any{"error": map[string]string{"code": "not_found", "message": "Absent draft"}})
		case path == "/application-drafts/legacy":
			if f.retryStatus != 0 {
				w.Header().Set("Retry-After", f.retryAfter)
				write(f.retryStatus, map[string]any{"error": map[string]string{"code": "artifact_uploads_busy"}})
				return
			}
			subject := "editor"
			if f.bearer == buildBearer("other") {
				subject = "other"
			}
			write(200, buildsession.Draft{ID: "legacy", ProjectID: "project", OwnerIdentity: buildsession.Owner{Issuer: "issuer", Subject: subject}})
		case path == "/access":
			actions := []string{"project.application.write", "project.compute.read", "project.compute.write", "project.workload.read"}
			if f.scopedCreator {
				actions = []string{"project.read", "application.create"}
			}
			if f.accessDenied {
				actions = []string{}
			}
			role := "Editor"
			if f.scopedCreator {
				role = "Viewer"
			} else if f.bearer == buildBearer("admin") {
				role = "Admin"
			}
			write(200, map[string]any{"projectId": "project", "member": true, "roles": []string{role}, "actions": actions})
		case path == "/application-drafts/creation-tools":
			write(200, map[string]any{"version": 1, "tools": []any{}})
		case path == "/application-drafts" && r.Method == "POST":
			require.Equal(t, "true", r.Header.Get("X-AppThrust-Require-Legacy"))
			var input buildsession.DraftInput
			require.NoError(t, json.NewDecoder(r.Body).Decode(&input))
			f.draft = buildsession.Draft{ID: "draft", ProjectID: "project", DraftRoute: buildsession.DraftRoute{Kind: "creation"}, OwnerIdentity: buildsession.Owner{Issuer: "issuer", Subject: "editor"}, Title: input.Title, Intent: input.Intent, SpecMarkdown: "platform initial", ETag: `"draft-1"`}
			if !f.missingETag {
				w.Header().Set("ETag", f.draft.ETag)
			}
			write(201, f.draft)
		case path == "/application-drafts/draft" && r.Method == "GET":
			if f.draftStatus != 0 {
				write(f.draftStatus, map[string]any{"error": map[string]string{"code": "not_found"}})
				return
			}
			if f.created {
				f.draft.CreatedApplicationID = "app"
			}
			w.Header().Set("ETag", f.draft.ETag)
			write(200, f.draft)
		case path == "/application-drafts/draft" && r.Method == "PATCH":
			require.Equal(t, f.draft.ETag, r.Header.Get("If-Match"))
			var input buildsession.DraftPatch
			require.NoError(t, json.NewDecoder(r.Body).Decode(&input))
			if input.PublishPreferences != nil && f.publishConflict {
				write(412, map[string]any{"error": map[string]any{"code": "failed_precondition", "details": map[string]string{"reason": "DraftVersionChanged"}}})
				return
			}
			if input.SpecMarkdown != nil {
				f.draft.SpecMarkdown = *input.SpecMarkdown
			}
			f.draft.PublishPreferences = input.PublishPreferences
			f.draft.ETag = fmt.Sprintf(`"draft-%d"`, len(f.methods))
			w.Header().Set("ETag", f.draft.ETag)
			write(200, f.draft)
		case path == "/dev-workspaces" && r.Method == "POST":
			write(201, buildsession.Workspace{ID: "workspace", ProjectID: "project", Scope: "applicationDraft", DraftID: "draft", OwnerUserID: "editor", Phase: "Ready"})
		case path == "/dev-workspaces/workspace" && r.Method == "GET":
			write(200, buildsession.Workspace{ID: "workspace", ProjectID: "project", Scope: "applicationDraft", DraftID: "draft", OwnerUserID: "editor", Phase: "Ready"})
		case path == "/dev-workspaces/workspace" && r.Method == "DELETE":
			write(202, map[string]any{"deleted": true})
		case path == "/dev-workspaces/workspace/agent-turns" && r.Method == "POST":
			var in prompts.AgentTurnRequest
			require.NoError(t, json.NewDecoder(r.Body).Decode(&in))
			var context struct {
				Expected domain.BuildReplyContext `json:"expected"`
			}
			require.NoError(t, json.Unmarshal([]byte(in.Inputs[1].Content), &context))
			var spec struct {
				Markdown string `json:"markdown"`
			}
			require.NoError(t, json.Unmarshal([]byte(in.Inputs[0].Content), &spec))
			reply := domain.BuildReply{SchemaVersion: 1, TurnID: context.Expected.TurnID, Attempt: context.Expected.Attempt, BaseSpecRevision: context.Expected.BaseSpecRevision, Answer: "The requested workflow can be described.", Changes: []string{}, Candidates: []domain.BuildCandidate{}, OpenDecisions: []domain.BuildOpenDecision{}, SuggestedReplies: []domain.BuildSuggestedReply{}}
			if context.Expected.Intent == "auto" {
				reply.SpecChanged = true
				reply.Summary = "Clarified the workflow"
				reply.Changes = []string{"Added the requested workflow"}
				spec.Markdown += "\nConfirmed workflow details."
			}
			raw, err := json.Marshal(reply)
			require.NoError(t, err)
			id := fmt.Sprintf("turn-%d", len(f.turns)+1)
			turn := buildsession.AgentTurn{ID: id, WorkspaceID: "workspace", Phase: "Succeeded", Outputs: []buildsession.Output{}, Events: []json.RawMessage{}}
			for i, path := range in.Outputs {
				body := raw
				if i == 1 {
					body = []byte(spec.Markdown)
				}
				size := int64(len(body))
				digest := domain.BuildSHA256(body)
				turn.Outputs = append(turn.Outputs, buildsession.Output{Path: path, Present: true, SHA256: digest, Size: &size})
				f.artifacts[path] = buildsession.Artifact{Bytes: body, ETag: `"` + digest + `"`}
			}
			f.turns[id] = turn
			write(202, turn)
		case strings.HasPrefix(path, "/dev-workspaces/workspace/agent-turns/"):
			write(200, f.turns[strings.TrimPrefix(path, "/dev-workspaces/workspace/agent-turns/")])
		case strings.HasPrefix(path, "/dev-workspaces/workspace/files/"):
			name := strings.TrimPrefix(path, "/dev-workspaces/workspace/files/")
			if r.Method == "DELETE" {
				delete(f.artifacts, name)
				write(200, map[string]string{"path": name})
			} else {
				artifact := f.artifacts[name]
				w.Header().Set("ETag", artifact.ETag)
				_, _ = w.Write(artifact.Bytes)
			}
		case path == "/application-drafts/draft/creation-plan-generations":
			require.Equal(t, f.draft.ETag, r.Header.Get("If-Match"))
			var in buildsession.PlanInput
			require.NoError(t, json.NewDecoder(r.Body).Decode(&in))
			generation := buildsession.Generation{ID: "generation", Status: "succeeded", InputSpecSHA256: in.ExpectedSpecSHA256}
			f.draft.Generations = []buildsession.Generation{generation}
			write(202, generation)
		default:
			t.Errorf("unexpected Platform request %s %s", r.Method, path)
			write(404, map[string]any{"error": map[string]string{"code": "not_found"}})
		}
	}))
	t.Cleanup(upstream.Close)
	client, err := buildsession.NewClient(upstream.URL, "project", nil)
	require.NoError(t, err)
	catalog, err := prompts.NewCatalog("test", nil)
	require.NoError(t, err)
	f.service, err = buildsession.NewService(t.Context(), database, client, catalog)
	require.NoError(t, err)
	require.NoError(t, database.Do(t.Context(), true, func(tx *store.Tx) error {
		_, err := tx.SetConversationSetting(domain.ConversationScope{InstallationID: "installation", ProjectID: "project"}, 0, domain.ConversationSettingInput{Mode: "on", Allowlist: []domain.ConversationSubject{}}, "person-admin", time.Now())
		return err
	}))
	auth, err := identity.New(identity.Trust{})
	require.NoError(t, err)
	f.api = New(database, auth, client.FreshProjectClient, f.directory.client(t), "")
	f.api.ConfigureBuildSessions(f.service, "installation")
	return f
}
func (f *buildHTTPFixture) call(t *testing.T, method, path, key, etag, body, schema string, status int) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("Authorization", f.bearer)
	r.Header.Set("Cookie", "private=cookie")
	r.Header.Set("Content-Type", "application/json")
	if key != "" {
		r.Header.Set("Idempotency-Key", key)
	}
	if etag != "" {
		r.Header.Set("If-Match", etag)
	}
	w := httptest.NewRecorder()
	before := len(f.methods)
	f.api.ServeHTTP(w, r)
	require.Equal(t, status, w.Code, w.Body.String())
	require.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	if method == "GET" {
		for _, call := range f.methods[before:] {
			require.True(t, strings.HasPrefix(call, "GET "), call)
		}
	}
	if schema != "" {
		schemas := writerSchemas(t)
		value, err := jsonschema.UnmarshalJSON(bytes.NewReader(w.Body.Bytes()))
		require.NoError(t, err)
		require.NoError(t, schemas[schema].Validate(value), w.Body.String())
	}
	return w
}
func sessionBody(t *testing.T, w *httptest.ResponseRecorder) BuildSession {
	var s BuildSession
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &s))
	return s
}
func turnBody(t *testing.T, w *httptest.ResponseRecorder) BuildTurn {
	var turn BuildTurn
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &turn))
	return turn
}
func TestBuildHandlersEveryOperationAndSchema(t *testing.T) {
	f := buildHTTPHarness(t)
	const base = "/api/console/v1/build-sessions"
	created := f.call(t, "POST", base, "create", "", `{"kind":"new-app","groupId":"group-builders","intent":"Track requests","locale":"en"}`, "BuildSession", 202)
	initial := sessionBody(t, created)
	require.Nil(t, initial.Publish)
	require.NotContains(t, created.Body.String(), `"publish"`)
	path := base + "/" + initial.ID
	replay := f.call(t, "POST", base, "create", "", `{"locale":"en","intent":"Track requests","groupId":"group-builders","kind":"new-app"}`, "BuildSession", 202)
	require.JSONEq(t, created.Body.String(), replay.Body.String())
	f.call(t, "GET", base, "", "", "", "BuildSessionList", 200)
	f.call(t, "GET", base+"/resolve?draftId=draft", "", "", "", "BuildResolve", 200)
	get := func() BuildSession { return sessionBody(t, f.call(t, "GET", path, "", "", "", "BuildSession", 200)) }
	advance := func(key string) {
		s := get()
		f.call(t, "POST", path+"/advance", key, fmt.Sprintf(`"bs-%d"`, s.Version), `{}`, "BuildSession", 202)
	}
	advance("workspace")
	advance("opening")
	s := get()
	require.NotNil(t, s.ActiveTurnID)
	turnPath := path + "/turns/" + *s.ActiveTurnID
	turn := turnBody(t, f.call(t, "GET", turnPath, "", "", "", "BuildTurn", 200))
	require.Equal(t, "awaiting_confirmation", turn.State)
	require.EqualValues(t, 0, get().Specification.Revision)
	f.call(t, "GET", path+"/turns", "", "", "", "BuildTurnList", 200)
	advance("cleanup-opening")
	s = get()
	f.call(t, "POST", turnPath+"/resolution", "accept", fmt.Sprintf(`"bs-%d"`, s.Version), `{"decision":"accept_spec"}`, "BuildTurn", 200)
	opposite := f.call(t, "POST", turnPath+"/resolution", "opposite", fmt.Sprintf(`"bs-%d"`, s.Version), `{"decision":"keep_spec"}`, "BuildError", 409)
	var decided BuildError
	require.NoError(t, json.Unmarshal(opposite.Body.Bytes(), &decided))
	require.Equal(t, "SpecificationAlreadyResolved", *decided.Details.Reason)
	f.call(t, "GET", path+"/spec-revisions/1", "", "", "", "BuildSpecRevision", 200)
	s = get()
	require.EqualValues(t, 1, s.Specification.Revision)
	next := f.call(t, "POST", path+"/turns", "question", fmt.Sprintf(`"bs-%d"`, s.Version), `{"kind":"conversation","message":"Can you explain?","intent":"question","baseSpecRevision":1}`, "BuildTurn", 202)
	require.NotEmpty(t, next.Header().Get("Location"))
	f.call(t, "GET", next.Header().Get("Location"), "", "", "", "BuildTurn", 200)
	advance("cleanup-question")
	s = get()
	plan := f.call(t, "POST", path+"/turns", "plan", fmt.Sprintf(`"bs-%d"`, s.Version), `{"kind":"request_plan","specRevision":1}`, "BuildTurn", 202)
	advance("start-plan")
	f.call(t, "GET", plan.Header().Get("Location"), "", "", "", "BuildTurn", 200)
	s = get()
	require.NotNil(t, s.Plan)
	require.False(t, s.Plan.Stale)
	require.EqualValues(t, 1, s.Plan.SpecRevision)
	changed := f.call(t, "POST", path+"/turns", "revise-plan", fmt.Sprintf(`"bs-%d"`, s.Version), `{"kind":"conversation","message":"Clarify the workflow","intent":"auto","baseSpecRevision":1}`, "BuildTurn", 202)
	f.call(t, "GET", changed.Header().Get("Location"), "", "", "", "BuildTurn", 200)
	advance("cleanup-revision")
	s = get()
	f.call(t, "POST", changed.Header().Get("Location")+"/resolution", "accept-revision", fmt.Sprintf(`"bs-%d"`, s.Version), `{"decision":"accept_spec"}`, "BuildTurn", 200)
	s = get()
	require.True(t, s.Plan.Stale)
	require.EqualValues(t, 1, s.Plan.SpecRevision)
	require.EqualValues(t, 2, s.Specification.Revision)
	f.created = true
	s = get()
	require.Equal(t, "created", s.Lifecycle)
	require.True(t, s.Plan.Stale, "external stale-plan creation must remain visible")
	advance("delete-conversation-workspace")
	s = get()
	require.Nil(t, s.Publish)
	version := fmt.Sprintf(`"bs-%d"`, s.Version)
	f.call(t, "PATCH", path+"/publish-preferences", "public", version, `{"name":"Requests","shareScope":"public"}`, "BuildError", 400)
	require.Equal(t, s.Version, get().Version)
	require.Nil(t, get().Publish)

	// Preferences are durable before synchronization. A lost dispatch must not
	// hide the accepted desired values when another tab reloads the session.
	f.service.Boundary = func(point string) error {
		if point == "set_publish_preferences.before_claim" {
			return errors.New("interrupted before publication dispatch")
		}
		return nil
	}
	f.call(t, "PATCH", path+"/publish-preferences", "publish", version, `{"name":"Requests","shareScope":"group"}`, "BuildError", 503)
	s = get()
	require.Equal(t, &BuildPublishObservation{Desired: BuildPublishInput{Name: "Requests", ShareScope: "group"}, Sync: BuildPublishSync{State: "pending"}}, s.Publish)
	var page BuildPage[BuildSession]
	require.NoError(t, json.Unmarshal(f.call(t, "GET", base, "", "", "", "BuildSessionList", 200).Body.Bytes(), &page))
	require.Len(t, page.Items, 1)
	require.Equal(t, s.Publish, page.Items[0].Publish)

	f.service.Boundary = nil
	f.publishConflict = true
	advance("publish-failure")
	s = get()
	require.Equal(t, BuildPublishInput{Name: "Requests", ShareScope: "group"}, s.Publish.Desired)
	require.Equal(t, "failed", s.Publish.Sync.State)
	require.Equal(t, "draft_spec_conflict", s.Publish.Sync.Failure.Error)
	require.Equal(t, "DraftVersionChanged", *s.Publish.Sync.Failure.Details.Reason)
	// A replay is the original accepted snapshot, not a new write or a
	// replacement for the current observation returned by GET.
	var accepted BuildPublishResult
	require.NoError(t, json.Unmarshal(f.call(t, "PATCH", path+"/publish-preferences", "publish", version, `{"name":"Requests","shareScope":"group"}`, "BuildPublishResult", 202).Body.Bytes(), &accepted))
	require.Equal(t, "pending", accepted.Sync.State)
	require.Equal(t, s.Publish, get().Publish)

	f.publishConflict = false
	f.call(t, "PATCH", path+"/publish-preferences", "publish-retry", fmt.Sprintf(`"bs-%d"`, s.Version), `{"name":"Revised Requests","shareScope":"company"}`, "BuildPublishResult", 202)
	s = get()
	require.Equal(t, &BuildPublishObservation{Desired: BuildPublishInput{Name: "Revised Requests", ShareScope: "company"}, Sync: BuildPublishSync{State: "applied"}}, s.Publish)
	archived := sessionBody(t, f.call(t, "POST", path+"/archive", "archive", fmt.Sprintf(`"bs-%d"`, s.Version), `{}`, "BuildSession", 202))
	require.Equal(t, s.Publish, archived.Publish)
	require.Equal(t, s.Publish, get().Publish)
	f.call(t, "POST", path+"/cancel", "cancel", `"bs-1"`, `{}`, "BuildError", 404)
}
func TestBuildHandlerPreconditionsAndFreshAuthorization(t *testing.T) {
	f := buildHTTPHarness(t)
	const base = "/api/console/v1/build-sessions"
	body := `{"kind":"new-app","groupId":"group-builders","intent":"Track requests","locale":"en"}`
	f.call(t, "POST", base, "", "", body, "BuildError", 428)
	created := sessionBody(t, f.call(t, "POST", base, "create", "", body, "BuildSession", 202))
	path := base + "/" + created.ID
	f.call(t, "POST", path+"/advance", "advance", "", `{}`, "BuildError", 428)
	conflict := f.call(t, "POST", path+"/advance", "advance", `"bs-1"`, `{}`, "BuildError", 412)
	var problem BuildError
	require.NoError(t, json.Unmarshal(conflict.Body.Bytes(), &problem))
	require.Equal(t, "version_conflict", problem.Error)
	require.NotNil(t, problem.Details.CurrentVersion)
	f.call(t, "POST", base, "create", "", strings.Replace(body, "Track requests", "Different", 1), "BuildError", 409)
	f.accessDenied = true
	f.call(t, "GET", path, "", "", "", "BuildError", 403)
	f.accessDenied = false
	f.directory.mu.Lock()
	f.directory.memberships = nil
	f.directory.mu.Unlock()
	f.call(t, "GET", path, "", "", "", "BuildError", 404)
}
func TestBuildConfigOfferClosesWithoutChangingResolver(t *testing.T) {
	f := buildHTTPHarness(t)
	request := httptest.NewRequest("GET", "/config", nil)
	request.Header.Set("Authorization", f.bearer)
	require.True(t, f.api.NewAppConversation(request))
	f.missingETag = true
	created := sessionBody(t, f.call(t, "POST", "/api/console/v1/build-sessions", "create", "", `{"kind":"new-app","groupId":"group-builders","intent":"Track requests","locale":"en"}`, "BuildSession", 202))
	require.False(t, f.api.NewAppConversation(request))
	response := f.call(t, "GET", "/api/console/v1/build-sessions/"+created.ID, "", "", "", "BuildSession", 200)
	session := sessionBody(t, response)
	require.Equal(t, "archived", session.Lifecycle)
	require.Equal(t, "PlatformCapabilityMissing", *session.Failure.Details.Reason)
	resolved := f.call(t, "GET", "/api/console/v1/build-sessions/resolve?draftId=draft", "", "", "", "BuildResolve", 200)
	require.Contains(t, resolved.Body.String(), created.ID)
	for _, call := range f.methods {
		require.NotContains(t, call, "dev-workspaces")
		require.NotContains(t, call, "DELETE")
	}
}

func TestBuildResolveScopedImprovementRequiresCurrentPrivateDraft(t *testing.T) {
	f := buildHTTPHarness(t)
	const base = "/api/console/v1/build-sessions/resolve?draftId=draft"
	f.accessDenied = true // No generic workspace access.
	f.api.links = nil
	f.draft = buildsession.Draft{
		ID: "draft", ProjectID: "project", Intent: "private intent",
		OwnerIdentity: buildsession.Owner{Issuer: "issuer", Subject: "editor"},
		DraftRoute:    buildsession.DraftRoute{ScopedAI: true, Kind: "improvement", CreatedStackID: "api"}, // Valid Platform ID, reserved Console slug.
	}
	w := f.call(t, "GET", base, "", "", "", "BuildResolve", 200)
	require.JSONEq(t, `{"engine":"platform-v1","draftId":"draft"}`, w.Body.String())
	f.call(t, "GET", base+"&draftId=other", "", "", "", "BuildError", 400)
	f.call(t, "GET", base+"&applicationStackId=other", "", "", "", "BuildError", 400)
	for _, field := range []*string{&f.draft.ID, &f.draft.ProjectID, &f.draft.OwnerIdentity.Subject, &f.draft.OwnerIdentity.Issuer} {
		original := *field
		*field = "other"
		w := f.call(t, "GET", base, "", "", "", "BuildError", 404)
		require.NotContains(t, w.Body.String(), "private")
		*field = original
	}
	f.draft.CreatedStackID = ""
	f.call(t, "GET", base, "", "", "", "BuildError", 503)
	f.draft.CreatedStackID = "quotes"
	for _, status := range []int{403, 404} {
		f.draftStatus = status
		w := f.call(t, "GET", base, "", "", "", "BuildError", 404)
		require.NotContains(t, w.Body.String(), "private")
		require.NotContains(t, w.Body.String(), "platform-v1")
	}
	f.draftStatus = 0
	f.draft.Kind = "creation"
	f.call(t, "GET", base, "", "", "", "BuildError", 503)
	f.draft.ScopedAI = false
	f.call(t, "GET", base, "", "", "", "BuildError", 503)
	for _, method := range f.methods {
		require.Equal(t, "GET /api/v1/projects/project/application-drafts/draft", method)
	}
}

func TestBuildResolveCannotReclassifyLocalBindingAsScoped(t *testing.T) {
	f := buildHTTPHarness(t)
	const base = "/api/console/v1/build-sessions"
	created := sessionBody(t, f.call(t, "POST", base, "create", "", `{"kind":"new-app","groupId":"group-builders","intent":"Private request","locale":"en"}`, "BuildSession", 202))
	f.draft.Kind, f.draft.ScopedAI, f.draft.CreatedStackID = "improvement", true, "quotes"
	f.directory.down.Store(true)
	before := len(f.methods)
	f.call(t, "GET", base+"/resolve?draftId=draft", "", "", "", "BuildError", 503)
	require.Len(t, f.methods, before, "an unresolved private binding must prevent even a Platform read")
	f.directory.down.Store(false)
	f.call(t, "GET", base+"/resolve?draftId=draft", "", "", "", "BuildError", 404)
	f.draft.DraftRoute = buildsession.DraftRoute{PlanningOnly: true}
	f.call(t, "GET", base+"/resolve?draftId=draft", "", "", "", "BuildError", 404)
	f.call(t, "GET", base+"/"+created.ID, "", "", "", "BuildError", 404)
	f.call(t, "POST", base+"/"+created.ID+"/advance", "advance", `"bs-1"`, `{}`, "BuildError", 403)
	for _, method := range f.methods[before:] {
		require.NotContains(t, method, "/dev-workspaces")
	}
}

func TestBuildErrorsHaveBoundedRetryAfter(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want string
	}{
		{"busy", &buildsession.Failure{Status: 503, Code: "artifact_uploads_busy", RetryAfter: "7"}, "7"},
		{"rate limit", &buildsession.Failure{Status: 429, Code: "service_unavailable", RetryAfter: "300"}, "300"},
		{"bounded", &buildsession.Failure{Status: 503, Code: "service_unavailable", RetryAfter: "301"}, "300"},
		{"zero", &buildsession.Failure{Status: 429, Code: "service_unavailable", RetryAfter: "0"}, "1"},
		{"negative", &buildsession.Failure{Status: 503, Code: "service_unavailable", RetryAfter: "-10"}, "1"},
		{"absent", &buildsession.Failure{Status: 503, Code: "artifact_uploads_busy"}, "2"},
		{"overflow", &buildsession.Failure{Status: 503, Code: "service_unavailable", RetryAfter: "9999999999999999999999999999999999"}, "2"},
		{"fraction", &buildsession.Failure{Status: 429, Code: "service_unavailable", RetryAfter: "1.5"}, "2"},
		{"date", &buildsession.Failure{Status: 503, Code: "service_unavailable", RetryAfter: "Wed, 21 Oct 2015 07:28:00 GMT"}, "2"},
		{"unsafe", &buildsession.Failure{Status: 503, Code: "service_unavailable", RetryAfter: "7\r\nPrivate: value"}, "2"},
		{"shared unavailable", &httpx.Error{Status: 503, Code: "store_unavailable", Message: "Unavailable"}, "2"},
		{"shared rate limit", &httpx.Error{Status: 429, Code: "rate_limited", Message: "Busy"}, "2"},
		{"internal unavailable", errors.New("database unavailable"), "2"},
		{"permanent failure", &buildsession.Failure{Status: 503, Code: "artifact_store_unsupported", Details: &buildsession.FailureDetails{Retryable: new(bool)}}, "2"},
		{"other status", &buildsession.Failure{Status: 409, Code: "conflict", RetryAfter: "7"}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			writeBuildError(w, httptest.NewRequest("GET", "/", nil), tc.err)
			require.Equal(t, tc.want, w.Header().Get("Retry-After"))
			if tc.name == "permanent failure" {
				var body BuildError
				require.NoError(t, json.Unmarshal(w.Body.Bytes(), &body))
				require.NotNil(t, body.Details.Retryable)
				require.False(t, *body.Details.Retryable)
			}
		})
	}
}

func TestBuildHandlerPreservesUpstreamRetryDelay(t *testing.T) {
	f := buildHTTPHarness(t)
	for _, status := range []int{429, 503} {
		f.retryStatus, f.retryAfter = status, "120"
		w := f.call(t, "GET", "/api/console/v1/build-sessions/resolve?draftId=legacy", "", "", "", "BuildError", status)
		require.Equal(t, "120", w.Header().Get("Retry-After"))
	}
}

func TestBuildUnavailableStoreRetainsV1ErrorContract(t *testing.T) {
	handler := Unavailable()
	for _, path := range []string{
		"/api/console/v1/build-sessions",
		"/api/console/v1/build-sessions/resolve?draftId=legacy",
		"/api/console/v1/build-sessions/89c00000-0000-4000-8000-000000000001/turns",
	} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		require.Equal(t, http.StatusServiceUnavailable, w.Code)
		require.Equal(t, "no-store", w.Header().Get("Cache-Control"))
		require.Equal(t, "2", w.Header().Get("Retry-After"))
		value, err := jsonschema.UnmarshalJSON(bytes.NewReader(w.Body.Bytes()))
		require.NoError(t, err)
		require.NoError(t, writerSchemas(t)["BuildError"].Validate(value))
		require.JSONEq(t, `{"error":"service_unavailable","message":"The console database is not available"}`, w.Body.String())
	}
	legacy := httptest.NewRecorder()
	handler.ServeHTTP(legacy, httptest.NewRequest(http.MethodGet, "/api/console/me", nil))
	require.Empty(t, legacy.Header().Get("Retry-After"))
	require.JSONEq(t, `{"error":"console_store_unavailable","message":"The console database is not available"}`, legacy.Body.String())
}
