package api

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/appserver-go/appserver/identity"
	"github.com/appthrust/builder-console/cmd/server/internal/buildsession"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
)

// Inspect only the Platform-owned routing fields. Never project a client
// request into this type or marshal it as the public response.
type aiTarget struct {
	ID               string `json:"id"`
	ProjectID        string `json:"projectId"`
	ScopedAI         bool   `json:"scopedAI"`
	Kind             string `json:"kind"`
	StackID          string `json:"createdApplicationStackId"`
	Purpose          string `json:"scopedAIPurpose"`
	WorkspaceID      string `json:"workspaceId"`
	WorkspaceStackID string `json:"applicationStackId"`
	Proposer         string `json:"proposer"`
	OriginID         string `json:"originDraftId"`
}

// The authenticated Platform read checks the current actor, immutable origin
// and live target (including UID). Console only narrows scoped improvements;
// an initial implementation can precede the Console application's binding.
func (a *API) improvementTarget(ctx context.Context, r *http.Request, claims identity.Identity, route authorityRoute, raw json.RawMessage) (string, error) {
	var target aiTarget
	if json.Unmarshal(raw, &target) != nil {
		return "", aiUnavailable()
	}
	if route.collection == "dev-workspace-operations" {
		// History items are Project-scoped by the endpoint and have a
		// workspaceId instead of a projectId in the document.
		if target.WorkspaceID == "" {
			return "", aiUnavailable()
		}
	} else if target.ID == "" || target.ProjectID != a.platform.ProjectID || (route.id != "" && target.ID != route.id) {
		return "", aiUnavailable()
	}
	if !target.ScopedAI {
		return "", nil
	}
	switch route.collection {
	case "application-drafts":
		switch target.Kind {
		case "creation":
			return "", nil
		case "improvement":
			if target.StackID != "" {
				return target.StackID, nil
			}
		}
	case "dev-workspaces", "dev-workspace-operations":
		switch target.Purpose {
		case "Planning", "Initial":
			return "", nil
		case "Improvement":
			if target.WorkspaceStackID != "" {
				return target.WorkspaceStackID, nil
			}
		}
	case "source-change-proposals":
		if target.Proposer == "" || target.OriginID == "" {
			return "", aiUnavailable()
		}
		if target.Proposer != claims.Principal.Subject {
			// Qualified reviewers do not need the initiator's Console roles or
			// access to the initiator's private conversation.
			if r.Method == http.MethodGet || r.Method == http.MethodHead {
				return "", nil
			}
			return "", httpx.Forbidden()
		}
		draft, err := a.authorityPlatform.GetDraft(ctx, r.Header.Get("Authorization"), target.OriginID)
		if err != nil {
			return "", err
		}
		if draft.ID == target.OriginID && draft.ProjectID == target.ProjectID && draft.ScopedAI && draft.Kind == "improvement" && draft.CreatedStackID != "" {
			return draft.CreatedStackID, nil
		}
	}
	return "", aiUnavailable()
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
	if route.id == "" {
		raw, err = a.filterAIList(ctx, claims, r, route, raw)
		if err != nil {
			return false, aiError(err, true)
		}
	} else {
		stack, err := a.improvementTarget(ctx, r, claims, route, raw)
		if err != nil {
			return false, aiError(err, read)
		}
		if stack != "" {
			if err := a.requireImprovement(ctx, claims, bearer, stack, read); err != nil {
				return false, err
			}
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

func (a *API) filterAIList(ctx context.Context, claims identity.Identity, r *http.Request, route authorityRoute, raw json.RawMessage) (json.RawMessage, error) {
	var page struct {
		Data []json.RawMessage `json:"data"`
	}
	if json.Unmarshal(raw, &page) != nil || page.Data == nil {
		return nil, aiUnavailable()
	}
	items := page.Data
	// Resolve the potentially remote origin drafts before the SQL transaction.
	var stacks map[int]string
	var visible map[string]bool
	for i, item := range items {
		stack, err := a.improvementTarget(ctx, r, claims, route, item)
		if err != nil {
			var denied *buildsession.Failure
			if !errors.As(err, &denied) || (denied.Status != 403 && denied.Status != 404) {
				return nil, err
			}
			items[i] = nil
			continue
		}
		if stack != "" {
			if stacks == nil {
				stacks, visible = make(map[int]string), make(map[string]bool)
			}
			stacks[i], visible[stack] = stack, false
		}
	}
	if len(visible) > 0 {
		err := a.withAIActor(ctx, claims, r.Header.Get("Authorization"), func(s *request) error {
			for stack := range visible {
				app, err := s.tx.AppByStackID(stack)
				if errors.Is(err, sql.ErrNoRows) {
					continue
				}
				if err != nil {
					return err
				}
				visible[stack] = domain.Capabilities(s.actor, app).Maintain
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	kept := items[:0]
	for i, item := range items {
		if stack := stacks[i]; item != nil && (stack == "" || visible[stack]) {
			kept = append(kept, item)
		}
	}
	if len(kept) == len(items) {
		return raw, nil
	}
	var doc, meta map[string]json.RawMessage
	if json.Unmarshal(raw, &doc) != nil || json.Unmarshal(doc["meta"], &meta) != nil || meta == nil {
		return nil, aiUnavailable()
	}
	meta["total"], _ = json.Marshal(len(kept))
	doc["meta"], _ = json.Marshal(meta)
	doc["data"], _ = json.Marshal(kept)
	if route.collection == "dev-workspaces" {
		summary, err := visibleWorkspaceSummary(kept, doc["idleAfter"], time.Now())
		if err != nil {
			return nil, err
		}
		doc["summary"] = summary
	}
	return json.Marshal(doc)
}

// Workspace lists are unpaginated. Do not retain counters for hidden rows.
func visibleWorkspaceSummary(items []json.RawMessage, idleAfter json.RawMessage, now time.Time) (json.RawMessage, error) {
	var interval string
	if json.Unmarshal(idleAfter, &interval) != nil {
		return nil, aiUnavailable()
	}
	idle, err := time.ParseDuration(interval)
	if err != nil {
		return nil, aiUnavailable()
	}
	counts := map[string]int{"total": len(items), "active": 0, "sleeping": 0, "stopped": 0, "retainedSourceVolumes": 0, "idleRetained": 0, "retired": 0, "degraded": 0}
	for _, raw := range items {
		var workspace struct {
			Phase          string    `json:"phase"`
			State          string    `json:"state"`
			LastActivityAt time.Time `json:"lastActivityAt"`
			SourceVolume   struct {
				State string `json:"state"`
			} `json:"sourceVolume"`
		}
		if json.Unmarshal(raw, &workspace) != nil {
			return nil, aiUnavailable()
		}
		active := false
		switch workspace.Phase {
		case "Pending", "Starting", "Ready", "Degraded", "Committing":
			active = true
			counts["active"]++
		case "Sleeping":
			counts["sleeping"]++
		case "Stopping", "Stopped", "Failed":
			counts["stopped"]++
		}
		switch workspace.State {
		case "Retired":
			counts["retired"]++
		case "Degraded":
			counts["degraded"]++
		}
		if workspace.SourceVolume.State == "Retained" {
			counts["retainedSourceVolumes"]++
			if !active && !workspace.LastActivityAt.IsZero() && workspace.LastActivityAt.Before(now.Add(-idle)) {
				counts["idleRetained"]++
			}
		}
	}
	return json.Marshal(counts)
}
