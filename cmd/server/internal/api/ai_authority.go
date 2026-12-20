package api

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/appserver-go/appserver/identity"
	"github.com/appthrust/builder-console/cmd/server/internal/buildsession"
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
		if method == http.MethodPost && len(parts) == 6 && parts[3] == "implementation-runs" && parts[4] != "" && parts[5] == "cancel" && !strings.HasSuffix(rest, "/") {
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
	if kind != "improvement" || json.Unmarshal(body["applicationStackId"], &stack) != nil || !buildsession.ValidStackID(stack) {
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

// ReverseProxy removes headers named by Connection. Never let that turn a
// conditional edit, consultation or generation into an unconditional write,
// lose a replay key, or remove the improvement admission decision.
func checkDraftHeaders(headers http.Header) error {
	for _, line := range headers.Values("Connection") {
		for field := range strings.SplitSeq(line, ",") {
			field = strings.TrimSpace(field)
			if strings.EqualFold(field, "If-Match") || strings.EqualFold(field, "Idempotency-Key") || strings.EqualFold(field, buildsession.RequireLegacyHeader) {
				return httpx.Invalid("Invalid Connection header")
			}
		}
	}
	return nil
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
	// Replace all browser values with the server's decision. Legacy takes
	// precedence; false pins scoped intake even if Project access changes.
	r.Header.Set(buildsession.RequireLegacyHeader, strconv.FormatBool(legacy))
	if !legacy {
		// Platform discovers a different qualified administrator at intake.
		// Scoped improvements need no Console registration or Directory.
		delete(body, "reviewers")
		return nil
	}

	if a.links == nil {
		return aiUnavailable()
	}
	authorize := a.inTransaction(ctx, false, func(s *request) error {
		app, err := s.tx.AppByStackID(stack)
		if errors.Is(err, sql.ErrNoRows) {
			return httpx.Forbidden()
		}
		if err != nil {
			return err
		}
		if err := requireCapability(s.actor, app, "propose"); err != nil {
			return err
		}
		reviewers := ownerSubjects(app.Owners)
		if len(reviewers) == 0 {
			return httpx.Fail(412, "reviewers_unavailable", "An app owner must sign in before a proposal can be created")
		}
		body["reviewers"], err = json.Marshal(reviewers)
		return err
	})
	err = a.resolveWithClient(ctx, claims, bearer, a.authorityPlatform.FreshProjectClient, true, false, true, authorize)
	return aiError(err, false)
}
