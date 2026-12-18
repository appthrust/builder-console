package api

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/appserver-go/appserver/identity"
	"github.com/appthrust/builder-console/cmd/server/internal/buildsession"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
)

// Inspect the decoded path, including percent-encoded route names. Resource
// IDs are validated before sending a read to the configured Project.
func aiRoute(method, path, project string) authorityRoute {
	rest, ok := strings.CutPrefix(path, "/api/v1/projects/")
	if !ok {
		return authorityRoute{}
	}
	parts := strings.Split(strings.TrimRight(rest, "/"), "/")
	if len(parts) < 2 {
		return authorityRoute{}
	}
	route := authorityRoute{collection: parts[1]}
	read := method == http.MethodGet || method == http.MethodHead
	switch route.collection {
	case "application-drafts":
		if method == http.MethodPost && len(parts) == 2 {
			route.required = "propose"
		}
	case "source-change-proposals", "dev-workspaces", "dev-workspace-operations":
	default:
		return authorityRoute{}
	}
	if parts[0] != project || (len(parts) > 2 && parts[2] == "") {
		route.required = "other-project"
		return route
	}
	if len(parts) == 2 {
		if read {
			route.required = "ai"
		}
		return route
	}
	if route.collection == "application-drafts" {
		if read && len(parts) == 3 && (parts[2] == "capabilities" || parts[2] == "creation-tools") {
			return route
		}
		// A stopped owner's exact-run cancellation is authorized by Platform
		// without reading the draft. Scoped success is 204 with no content.
		if method == http.MethodPost && len(parts) == 6 && parts[2] != "" && parts[3] == "implementation-runs" && parts[4] != "" && parts[5] == "cancel" {
			return route
		}
	}
	// The reviewer is not the initiator. Platform independently authenticates
	// them and checks the reviewed head and base at decision time.
	if route.collection == "source-change-proposals" && method == http.MethodPost && len(parts) == 4 && parts[3] == "decisions" {
		return route
	}
	route.required, route.id, route.detail = "ai", parts[2], len(parts) == 3
	return route
}

// Go's struct decoder accepts case aliases and duplicate fields. Reject them
// before choosing the path or replacing caller-supplied reviewer candidates.
func parseImprovement(payload []byte) (map[string]json.RawMessage, string, error) {
	bad := func() (map[string]json.RawMessage, string, error) {
		return nil, "", httpx.Invalid("Invalid draft request")
	}
	d := json.NewDecoder(bytes.NewReader(payload))
	if tok, err := d.Token(); err != nil || tok != json.Delim('{') {
		return bad()
	}
	body := make(map[string]json.RawMessage)
	for d.More() {
		token, err := d.Token()
		key, ok := token.(string)
		if err != nil || !ok || body[key] != nil {
			return bad()
		}
		for _, canonical := range []string{"kind", "applicationStackId", "reviewers"} {
			if key != canonical && strings.EqualFold(key, canonical) {
				return bad()
			}
		}
		var value json.RawMessage
		if d.Decode(&value) != nil {
			return bad()
		}
		body[key] = value
	}
	if _, err := d.Token(); err != nil {
		return bad()
	}
	if _, err := d.Token(); err != io.EOF {
		return bad()
	}
	var kind, stack string
	if body["kind"] != nil && json.Unmarshal(body["kind"], &kind) != nil {
		return bad()
	}
	if kind == "" || kind == "creation" {
		return nil, "", nil
	}
	if kind != "improvement" || json.Unmarshal(body["applicationStackId"], &stack) != nil || !domain.ValidSlug(stack) {
		return bad()
	}
	return body, stack, nil
}

func aiUnavailable() error {
	return httpx.Fail(503, "service_unavailable", "Development permissions are temporarily unavailable")
}

func aiError(err error, read bool) error {
	if err == nil {
		return nil
	}
	var upstream *buildsession.Failure
	if errors.As(err, &upstream) {
		err = httpx.Fail(upstream.Status, upstream.Code, upstream.Message)
	}
	var response *httpx.Error
	if !errors.As(directoryError(err), &response) || response.Status >= 500 {
		return aiUnavailable()
	}
	if read && (response.Status == 403 || response.Status == 404) {
		return httpx.NotFound()
	}
	return response
}

// A fresh Directory view and Project client are both necessary: Maintain
// depends on current owners, group management and Console administrator roles.
func (a *API) withAIActor(ctx context.Context, claims identity.Identity, bearer string, apply func(*request) error) error {
	if a.authorityPlatform == nil {
		return aiUnavailable()
	}
	return a.resolveWithClient(ctx, claims, bearer, a.authorityPlatform.FreshProjectClient(), true, false, true, a.inTransaction(ctx, false, apply))
}

func improvementApp(s *request, stack string) (domain.App, error) {
	app, err := s.tx.AppByStackID(stack)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.App{}, httpx.Forbidden()
	}
	return app, err
}

func (a *API) requireImprovement(ctx context.Context, claims identity.Identity, bearer, stack string, read bool) error {
	err := a.withAIActor(ctx, claims, bearer, func(s *request) error {
		app, err := improvementApp(s, stack)
		if err != nil {
			return err
		}
		return requireCapability(s.actor, app, "maintain")
	})
	return aiError(err, read)
}

func (a *API) admitImprovement(ctx context.Context, claims identity.Identity, r *http.Request, stack string, body map[string]json.RawMessage) error {
	if a.authorityPlatform == nil {
		return aiUnavailable()
	}
	bearer := r.Header.Get("Authorization")
	legacy, scoped, err := a.authorityPlatform.ImprovementAccess(ctx, bearer, stack)
	if err != nil {
		return aiError(err, false)
	}
	if !legacy && !scoped {
		return httpx.Forbidden()
	}
	err = a.withAIActor(ctx, claims, bearer, func(s *request) error {
		app, err := improvementApp(s, stack)
		if err != nil {
			return err
		}
		permission := "maintain"
		if legacy {
			permission = "propose"
		}
		if err := requireCapability(s.actor, app, permission); err != nil {
			return err
		}
		// Fence admission and idempotent replays against a concurrent change
		// in Project authority. A browser may not select a different route.
		r.Header.Del(buildsession.RequireLegacyHeader)
		if legacy {
			// ReverseProxy strips any request header named by Connection.
			// Refuse attempts to turn this precondition into a hop header.
			for _, line := range r.Header.Values("Connection") {
				for _, field := range strings.Split(line, ",") {
					if strings.EqualFold(strings.TrimSpace(field), buildsession.RequireLegacyHeader) {
						return httpx.Invalid("Invalid Connection header")
					}
				}
			}
			r.Header.Set(buildsession.RequireLegacyHeader, "true")
		}
		reviewers := ownerSubjects(app.Owners)
		if legacy && len(reviewers) == 0 {
			return httpx.Fail(412, "reviewers_unavailable", "An app owner must sign in before a proposal can be created")
		}
		// For scoped proposals these are candidates only. Platform checks a
		// different qualified reviewer, including an eligible Project admin.
		if !legacy {
			reviewers = slices.DeleteFunc(reviewers, func(subject string) bool { return subject == claims.Principal.Subject })
			if len(reviewers) == 0 {
				delete(body, "reviewers")
				return nil
			}
		}
		body["reviewers"], err = json.Marshal(reviewers)
		return err
	})
	return aiError(err, false)
}
