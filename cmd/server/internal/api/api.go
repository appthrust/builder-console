package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"github.com/appthrust/appserver-go/appserver/httpx"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/appthrust/appserver-go/appserver/identity"
	"github.com/appthrust/appserver-go/appserver/launcher"
	"github.com/appthrust/appserver-go/appserver/link"
	platform "github.com/appthrust/appserver-go/appserver/platformclient"
	"github.com/appthrust/builder-console/cmd/server/internal/buildsession"
	"github.com/appthrust/builder-console/cmd/server/internal/directoryview"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/appthrust/builder-console/cmd/server/internal/store"
)

type API struct {
	store             *store.Store
	identity          *identity.Authenticator
	platform          *platform.Client
	projectClient     func() *platform.Client
	directory         *directoryview.View
	links             *link.Client
	publicURL         string
	mux               *http.ServeMux
	legacyUsage       *legacyAccessUsage
	appByPathHandler  http.HandlerFunc
	stackMu           sync.Mutex
	stackURLs         map[string]cachedStackURLs
	builds            *buildsession.Service
	installationID    string
	authorityPlatform *buildsession.Client
	requireDepartment bool
}

// ConfigureDepartmentPolicy sets the installation's Project policy before serving.
func (a *API) ConfigureDepartmentPolicy(required bool) {
	a.requireDepartment = required
}

type request struct {
	r                   *http.Request
	w                   http.ResponseWriter
	tx                  *store.Tx
	person              domain.Person
	actor               domain.Actor
	groups              []domain.Group
	effectiveGroupIDs   []string
	directory           *directoryview.Session
	access              platform.ProjectAccess
	bearer              string
	platformUnavailable bool
	claims              identity.Identity
	authorityApps       map[authorityRoute][]domain.App
	authorityStackCache map[string]buildsession.ConsoleStack
}

type endpoint func(*request) (any, int, error)

type rawBody struct {
	contentType  string
	data         []byte
	cacheControl string
}

// Links keeps SDK operations and reverse proxy requests on the same transport.
type Links struct {
	client    *link.Client
	transport http.RoundTripper
}

func NewLinks(resolver *link.Resolver, transport http.RoundTripper) *Links {
	return &Links{client: link.NewClient(resolver, transport), transport: transport}
}

// Project access is cached per SDK client. Share the HTTP transport, never a
// role decision between requests, including reads that drive Console actions.
func New(database *store.Store, auth *identity.Authenticator, projectClient func() *platform.Client, links *Links, publicURL string) *API {
	a := &API{store: database, identity: auth, projectClient: projectClient, publicURL: publicURL, mux: http.NewServeMux()}
	var transport http.RoundTripper
	if links != nil {
		a.links, transport = links.client, links.transport
		// Shared authorization can be withdrawn while idle. Never satisfy a
		// later request from a process-local membership or identity cache.
		if transport == nil {
			a.directory = directoryview.New(a.links)
		}
	}
	if projectClient != nil {
		a.platform = projectClient()
	}
	a.registerAuthz()
	a.mux.Handle("GET /launcher/entries", launcher.NewEntriesHandler(appEntrySource{api: a}, a.identity.Authenticate))
	a.mux.HandleFunc("GET /api/console/openapi.json", a.openAPI)
	a.route("GET /api/console/me", false, true, a.me)
	a.route("GET /api/console/inbox", false, true, a.inbox)
	a.route("GET /api/console/resolve", false, true, a.resolve)
	a.mux.Handle("/api/console/directory/", a.directoryProxy(transport))
	a.route("POST /api/console/admin/directory-migrate", true, true, a.migrateDirectory)
	a.route("GET /api/console/apps", false, true, a.apps)
	a.appByPathHandler = a.routeHandler(false, true, a.appByPath)
	a.route("GET /api/console/apps/{id}", false, true, a.app)
	a.route("GET /api/console/apps/{id}/tools", false, true, a.appTools)
	a.route("GET /api/console/apps/{id}/directory-entry", false, true, a.directoryEntry)
	// Resolve department membership and maintenance authority before the transaction.
	a.mux.HandleFunc("POST /api/console/apps", a.routeHandlerMode(true, true, true, true, a.createApp))
	a.mux.HandleFunc("PATCH /api/console/apps/{id}", a.routeHandlerMode(true, true, true, true, a.patchApp))
	a.mux.HandleFunc("POST /api/console/apps/{id}/bind", a.routeHandlerMode(true, true, true, true, a.bindApp))
	a.mux.HandleFunc("DELETE /api/console/apps/{id}", a.routeHandlerMode(true, true, true, true, a.deleteApp))
	a.route("GET /api/console/apps/{id}/comments", false, true, a.comments)
	a.route("POST /api/console/apps/{id}/comments", true, true, a.createComment)
	a.route("POST /api/console/apps/{id}/comments/seen", true, true, a.markCommentsSeen)
	a.route("DELETE /api/console/apps/{id}/comments/{cid}", true, true, a.deleteComment)
	a.route("GET /api/console/apps/{id}/screenshots/{sid}", false, true, a.screenshot)
	a.route("POST /api/console/apps/{id}/screenshots", true, true, a.uploadScreenshot)
	a.route("DELETE /api/console/apps/{id}/screenshots/{sid}", true, true, a.deleteScreenshot)
	a.route("PATCH /api/console/apps/{id}/screenshots", true, true, a.reorderScreenshots)
	a.legacyUsage = processLegacyUsage
	a.registerAccessRequests()
	a.route("GET /api/console/admin/platform", false, true, a.settings)
	a.route("GET /api/console/admin/conversation", false, true, a.getConversationSetting)
	a.route("PUT /api/console/admin/conversation", true, true, a.putConversationSetting)
	a.registerBuildSessions()
	a.route("/", false, false, func(*request) (any, int, error) { return nil, 0, httpx.NotFound() })
	return a
}

func Unavailable() http.Handler {
	return processLegacyUsage.unavailable()
}

func (usage *legacyAccessUsage) unavailable() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		usage.recordUnavailable(r)
		err := httpx.Fail(503, "console_store_unavailable", "The console database is not available")
		if strings.HasPrefix(r.URL.Path, "/api/console/v1/build-sessions") {
			w.Header().Set("Cache-Control", "no-store")
			writeBuildError(w, r, err)
			return
		}
		httpx.WriteError(w, err, "console")
	})
}

// ServeMux cannot order by-path/{path...} against {id}/access-requests or {id}/comments.
func appByPathRequest(r *http.Request) bool {
	return (r.Method == http.MethodGet || r.Method == http.MethodHead) && strings.HasPrefix(r.URL.Path, "/api/console/apps/by-path/")
}

func (a *API) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if a.links == nil && strings.HasPrefix(r.URL.Path, "/api/console/") && r.URL.Path != "/api/console/openapi.json" && !buildResolveRequest(r) {
		a.legacyUsage.recordUnavailable(r)
		if strings.HasPrefix(r.URL.Path, "/api/console/v1/build-sessions") {
			writeBuildError(w, r, directoryError(link.ErrUnavailable))
			return
		}
		httpx.WriteError(w, directoryError(link.ErrUnavailable), "console")
		return
	}
	if appByPathRequest(r) {
		r.SetPathValue("path", strings.TrimPrefix(r.URL.Path, "/api/console/apps/by-path/"))
		a.appByPathHandler(w, r)
		return
	}
	a.mux.ServeHTTP(w, r)
}

func (a *API) route(pattern string, mutation, needsRoles bool, handler endpoint) {
	a.mux.HandleFunc(pattern, a.routeHandler(mutation, needsRoles, handler))
}

func (a *API) routeHandler(mutation, needsRoles bool, handler endpoint) http.HandlerFunc {
	return a.routeHandlerMode(mutation, needsRoles, true, false, handler)
}

// Build handlers reuse authentication and Directory resolution, but own their
// short transactions so no external HTTP call occurs inside Store.Do.
func (a *API) routeHandlerMode(mutation, needsRoles, transactional, fresh bool, handler endpoint) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		r = r.WithContext(ctx)
		claims, bearer, err := a.identity.Authenticate(ctx, r.Header.Get("Authorization"))
		if err != nil {
			if !transactional {
				status := http.StatusUnauthorized
				if errors.Is(err, identity.ErrUnavailable) {
					status = http.StatusServiceUnavailable
				}
				writeBuildError(w, r, httpx.Fail(status, "unauthorized", "Authentication is required"))
				return
			}
			if errors.Is(err, identity.ErrUnavailable) {
				httpx.WriteError(w, httpx.Fail(503, "identity_unavailable", "The identity provider is temporarily unavailable"), "console")
				return
			}
			if errors.Is(err, identity.ErrRawKeyNotAccepted) {
				httpx.WriteError(w, httpx.Fail(401, "raw_key_not_accepted", "Exchange the access key for an assertion before calling this API"), "console")
				return
			}
			httpx.WriteError(w, httpx.Fail(401, "unauthenticated", "A valid bearer token is required"), "console")
			return
		}
		var body any
		var status int
		me := r.Method == http.MethodGet && r.URL.Path == "/api/console/me"
		run := a.withRequest
		if !transactional {
			run = func(ctx context.Context, claims identity.Identity, bearer string, mutation, needsRoles, me, fresh bool, handler func(*request) error) error {
				// Resolve checks for private bindings before deciding whether
				// this draft needs Directory. It still requires authentication.
				if buildResolveRequest(r) {
					return handler(&request{claims: claims})
				}
				return a.withResolvedRequest(ctx, claims, bearer, needsRoles, me, fresh, handler)
			}
		}
		err = run(ctx, claims, bearer, mutation, needsRoles, me, fresh, func(state *request) error {
			state.r, state.w = r, w
			if !transactional {
				// Authenticate may normalize the scheme; forwarding must preserve
				// the exact value that the caller supplied.
				state.bearer = r.Header.Get("Authorization")
			}
			var failure error
			body, status, failure = handler(state)
			return failure
		})
		if err != nil {
			var rejection *domain.BuildRejection
			if errors.As(err, &rejection) {
				writeBuildError(w, r, err)
				return
			}
			if !transactional {
				writeBuildError(w, r, err)
				return
			}
			httpx.WriteError(w, directoryError(err), "console")
			return
		}
		if status == http.StatusNoContent {
			w.WriteHeader(status)
			return
		}
		if raw, ok := body.(rawBody); ok {
			w.Header().Set("Content-Type", raw.contentType)
			w.Header().Set("Content-Length", strconv.Itoa(len(raw.data)))
			w.Header().Set("Cache-Control", raw.cacheControl)
			w.WriteHeader(status)
			if r.Method != http.MethodHead {
				_, _ = w.Write(raw.data)
			}
			return
		}
		httpx.WriteJSON(w, status, body)
	}
}

// withRequest shares Directory membership, project access and transaction setup
// between console routes and capability providers. me retains the self-profile
// route's degraded-platform and non-member behavior. fresh resolves the same
// uncached Directory view as build sessions before opening the transaction.
func (a *API) withRequest(ctx context.Context, claims identity.Identity, bearer string, mutation, needsRoles, me, fresh bool, handler func(*request) error) error {
	return a.withResolvedRequest(ctx, claims, bearer, needsRoles, me, fresh, a.inTransaction(ctx, mutation, handler))
}

func (a *API) inTransaction(ctx context.Context, mutation bool, handler func(*request) error) func(*request) error {
	return func(state *request) error {
		return directoryError(a.store.Do(ctx, mutation, func(tx *store.Tx) error {
			state.tx = tx
			tx.DirectoryGroups = state.groups
			tx.HydratePeople = state.directory.People
			return handler(state)
		}))
	}
}

func (a *API) withResolvedRequest(ctx context.Context, claims identity.Identity, bearer string, needsRoles, me, fresh bool, handler func(*request) error) error {
	return a.resolveWithClient(ctx, claims, bearer, a.projectClient, needsRoles, me, fresh, handler)
}

func (a *API) directoryView(fresh bool) *directoryview.View {
	if fresh || a.directory == nil {
		return directoryview.New(a.links)
	}
	return a.directory
}

func (a *API) resolveWithClient(ctx context.Context, claims identity.Identity, bearer string, projectClient func() *platform.Client, needsRoles, me, fresh bool, handler func(*request) error) error {
	view := a.directoryView(fresh)
	state := &request{bearer: bearer, claims: claims, directory: view.Session(ctx, bearer)}
	var err error
	if me {
		self, failure := view.Me(ctx, bearer)
		err = failure
		state.person, state.effectiveGroupIDs = self.Person, self.EffectiveGroupIDs
	} else {
		state.person, err = view.PersonBySubject(ctx, bearer, claims.Principal.Subject)
		if err == nil && state.person.ID == "" {
			err = httpx.Fail(403, "unknown_person", "Sign in to Directory before using the console")
		}
		if err == nil {
			state.effectiveGroupIDs, err = view.EffectiveGroups(ctx, bearer, state.person.ID)
		}
	}
	if err != nil {
		return directoryError(err)
	}
	if needsRoles {
		state.access, err = projectClient().Access(ctx, claims.Principal.Subject, bearer)
		if err != nil {
			if me {
				state.platformUnavailable = true
			} else {
				return upstreamError()
			}
		}
		if state.access.NotMember && !me {
			message := "This Project belongs to a Team; ask its administrator to add you"
			return httpx.Fail(403, "not_project_member", message)
		}
	}
	state.groups, err = view.Groups(ctx, bearer)
	if err != nil {
		return directoryError(err)
	}
	state.actor = domain.NewActor(state.person.ID, domain.Roles(state.access.Roles), state.effectiveGroupIDs, state.groups)
	if needsRoles && !state.access.NotMember {
		profile, failure := view.Profile(ctx, bearer, state.person.ID)
		if failure != nil {
			return directoryError(failure)
		}
		for _, m := range profile.Memberships {
			if m.Role == "manager" {
				state.actor.GroupRoles[m.Group.ID] = "manager"
			}
		}
	}
	return handler(state)
}

func upstreamError() error {
	return httpx.Fail(502, "upstream_unavailable", "The platform is temporarily unavailable")
}

func directoryError(err error) error {
	if errors.Is(err, link.ErrUnavailable) || errors.Is(err, link.ErrAbsent) {
		return httpx.Fail(503, "console_link_unavailable", "The linked built-in app is temporarily unavailable")
	}
	var denied *link.DeniedError
	if errors.As(err, &denied) {
		return httpx.Fail(denied.Status, "link_denied", "The linked built-in app denied access")
	}
	var rejected *link.RejectedError
	if errors.As(err, &rejected) {
		return httpx.Fail(rejected.Status, rejected.Code, rejected.Message)
	}
	return err
}

func (s *request) personByID(id string) (domain.Person, error) {
	people, err := s.directory.People([]string{id})
	if err != nil {
		return domain.Person{}, err
	}
	person := people[id]
	if person.Unknown {
		return person, httpx.NotFound()
	}
	return person, nil
}
func decode(s *request, target any) error {
	mediaType, _, err := mime.ParseMediaType(s.r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		return httpx.Invalid("Content-Type must be application/json")
	}
	body, err := io.ReadAll(http.MaxBytesReader(s.w, s.r.Body, 1<<20))
	if err != nil {
		return httpx.Invalid("Request body exceeds the size limit")
	}
	body = bytes.TrimSpace(body)
	if len(body) == 0 || body[0] != '{' {
		return httpx.Invalid("Request body must be a JSON object")
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return httpx.Invalid("Request body contains invalid or unknown fields")
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return httpx.Invalid("Request body must contain one JSON object")
	}
	return nil
}

func (s *request) findGroup(id string) (domain.Group, error) {
	for _, g := range s.groups {
		if g.ID == id {
			return g, nil
		}
	}
	return domain.Group{}, httpx.NotFound()
}

func normalizedPath(raw string) (string, error) {
	path := strings.Trim(raw, "/")
	if path == "" {
		return "", httpx.NotFound()
	}
	if id, personal := strings.CutPrefix(path, domain.PersonalAppPathPrefix); personal && domain.ValidSlug(id) {
		return path, nil
	}
	for _, segment := range strings.Split(path, "/") {
		if !domain.ValidSlug(segment) {
			return "", httpx.NotFound()
		}
	}
	return path, nil
}
