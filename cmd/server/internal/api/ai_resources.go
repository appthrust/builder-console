package api

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/appserver-go/appserver/identity"
	"github.com/appthrust/builder-console/cmd/server/internal/buildsession"
)

// Inspect only the Platform-owned routing fields. Never project a client
// request into this type or marshal it as the public response.
type aiTarget struct {
	ID               string             `json:"id"`
	ProjectID        string             `json:"projectId"`
	ScopedAI         bool               `json:"scopedAI"`
	Kind             string             `json:"kind"`
	StackID          string             `json:"createdApplicationStackId"`
	Purpose          string             `json:"scopedAIPurpose"`
	WorkspaceID      string             `json:"workspaceId"`
	WorkspaceStackID string             `json:"applicationStackId"`
	OwnerUserID      string             `json:"ownerUserId"`
	OwnerIdentity    buildsession.Owner `json:"ownerIdentity"`
	ApplicationID    string             `json:"applicationId"`
	Proposer         string             `json:"proposer"`
	Reviewers        []string           `json:"reviewers"`
	OriginID         string             `json:"originDraftId"`
	Origin           struct {
		Kind string `json:"kind"`
		Name string `json:"name"`
	} `json:"origin"`
}

// Platform authorizes the caller and checks live UIDs, including the draft
// behind each proposal and workspace. Validate the returned routing identity;
// never fetch a reviewer's private origin draft or re-filter a Platform page.
func (t *aiTarget) validate(route authorityRoute, project string, caller buildsession.Owner, read bool) error {
	if t.ID == "" || (route.id != "" && t.ID != route.id) {
		return aiUnavailable()
	}
	if route.collection == "dev-workspace-operations" {
		// History is Project-scoped by the endpoint, not by a projectId field.
		if t.WorkspaceID == "" || (t.ProjectID != "" && t.ProjectID != project) {
			return aiUnavailable()
		}
	} else if t.ProjectID != project {
		return aiUnavailable()
	}
	if !t.ScopedAI {
		return nil
	}
	switch route.collection {
	case "application-drafts":
		if t.Kind != "creation" && (t.Kind != "improvement" || !buildsession.ValidStackID(t.StackID)) {
			return aiUnavailable()
		}
		if t.OwnerIdentity != caller {
			return httpx.Forbidden()
		}
	case "dev-workspaces", "dev-workspace-operations":
		switch t.Purpose {
		case "Planning", "Initial":
		case "Improvement":
			if !buildsession.ValidStackID(t.WorkspaceStackID) {
				return aiUnavailable()
			}
		default:
			return aiUnavailable()
		}
		if route.collection == "dev-workspaces" && t.OwnerUserID != caller.Subject {
			return httpx.Forbidden()
		}
	case "source-change-proposals":
		if t.ApplicationID == "" || t.Proposer == "" || t.OriginID == "" || t.Origin.Kind != "ApplicationDraft" || t.Origin.Name != t.OriginID {
			return aiUnavailable()
		}
		if t.Proposer != caller.Subject && (!read || !slices.Contains(t.Reviewers, caller.Subject)) {
			return httpx.Forbidden()
		}
	}
	return nil
}

// Return a read from the same document that was checked. Nested routes and
// mutations are forwarded only after authorizing the actual parent resource.
func (a *API) authorizeAIResource(ctx context.Context, claims identity.Identity, r *http.Request, w http.ResponseWriter, route authorityRoute) (bool, error) {
	if a.authorityPlatform == nil {
		return false, aiUnavailable()
	}
	read := r.Method == http.MethodGet || r.Method == http.MethodHead
	query := ""
	if read && (route.detail || route.id == "") {
		query = r.URL.RawQuery
	}
	bearer := r.Header.Get("Authorization")
	raw, headers, err := a.authorityPlatform.AIResource(ctx, bearer, route.collection, route.id, query)
	if err != nil {
		return false, aiError(err, read)
	}
	caller := buildsession.Owner{Subject: claims.Principal.Subject}
	validate := func(target *aiTarget) error {
		if route.collection == "application-drafts" && target.ScopedAI && caller.Issuer == "" {
			issuer, err := authenticatedIssuer(bearer)
			if err != nil {
				return err
			}
			caller.Issuer = issuer
		}
		return target.validate(route, a.platform.ProjectID, caller, read)
	}
	if route.id == "" {
		var page struct {
			Data []aiTarget `json:"data"`
		}
		if json.Unmarshal(raw, &page) != nil || page.Data == nil {
			return false, aiUnavailable()
		}
		for i := range page.Data {
			if err := validate(&page.Data[i]); err != nil {
				return false, aiError(err, true)
			}
		}
	} else {
		var target aiTarget
		if json.Unmarshal(raw, &target) != nil {
			return false, aiUnavailable()
		}
		if err := validate(&target); err != nil {
			return false, aiError(err, read)
		}
		if !read || !route.detail {
			return false, nil
		}
		if etag := headers.Get("ETag"); etag != "" {
			w.Header().Set("ETag", etag)
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(raw)
	}
	return true, nil
}
