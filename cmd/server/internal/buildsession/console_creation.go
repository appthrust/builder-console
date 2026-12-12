package buildsession

import (
	"context"
	"encoding/json"
	"net/http"
)

// ConsoleCreation contains only the product identities confirmed by the
// requester-only lifecycle read. A planned name is not a creation receipt.
type ConsoleCreation struct {
	Stage              string `json:"stage"`
	ApplicationID      string `json:"applicationId"`
	SourceRepositoryID string `json:"sourceRepositoryId"`
	StackID            string `json:"stackId"`
}

type consoleLifecycleReceipt struct {
	ConsoleCreation
	Operation struct {
		ID           string `json:"id"`
		Type         string `json:"type"`
		State        string `json:"state"`
		Reason       string `json:"reason"`
		WriteChannel string `json:"writeChannel"`
		Resource     struct {
			Kind          string `json:"kind"`
			ID            string `json:"id"`
			ProjectID     string `json:"projectId"`
			ApplicationID string `json:"applicationId"`
		} `json:"resource"`
		Links struct {
			Self string `json:"self"`
		} `json:"links"`
	} `json:"operation"`
	Retirement json.RawMessage `json:"retirement"`
}

func (c *Client) lifecycleReceipt(ctx context.Context, bearer, id string) (consoleLifecycleReceipt, error) {
	path, err := resourcePath(c.prefix+"/application-lifecycle/executions", id)
	if err != nil {
		return consoleLifecycleReceipt{}, err
	}
	var receipt consoleLifecycleReceipt
	if _, err := c.json(ctx, bearer, http.MethodGet, path, "", "", nil, &receipt); err != nil {
		return consoleLifecycleReceipt{}, err
	}
	op := receipt.Operation
	if op.ID != id || op.WriteChannel != "W" || op.Links.Self != path ||
		op.Resource.Kind != "ApplicationLifecycleExecution" || op.Resource.ID != id || op.Resource.ProjectID != c.project ||
		op.Resource.ApplicationID != receipt.ApplicationID {
		return consoleLifecycleReceipt{}, failure(http.StatusConflict, "invalid_lifecycle_receipt")
	}
	return receipt, nil
}

func (c *Client) ConsoleCreation(ctx context.Context, bearer, id string) (ConsoleCreation, error) {
	receipt, err := c.lifecycleReceipt(ctx, bearer, id)
	if err != nil {
		return ConsoleCreation{}, err
	}
	op := receipt.Operation
	if op.Type != "applicationLifecycle.create" || op.Reason == "creation_no_longer_bindable" ||
		receipt.Retirement != nil || !receipt.validState(op.State) {
		return ConsoleCreation{}, failure(http.StatusConflict, "invalid_creation_receipt")
	}
	return receipt.ConsoleCreation, nil
}

// Cancellation can complete before the first resource was created. Its sole
// identity is the operation originally linked by this draft's creator.
func (c *Client) VerifyConsoleCancellation(ctx context.Context, bearer, id string) error {
	receipt, err := c.lifecycleReceipt(ctx, bearer, id)
	if err != nil {
		return err
	}
	if receipt.Operation.Type != "applicationLifecycle.create" || receipt.Operation.State != "canceled" ||
		receipt.Stage != "cancelled" || receipt.Retirement != nil {
		return failure(http.StatusConflict, "creation_not_cancelled")
	}
	return nil
}

// A completed retirement is proof for the recorded graph. Never look up a
// possibly reused application name, or accept a completed stack detachment.
func (c *Client) VerifyConsoleRetirement(ctx context.Context, bearer, id, applicationID, stackID string) error {
	receipt, err := c.lifecycleReceipt(ctx, bearer, id)
	if err != nil {
		return err
	}
	var plan struct {
		Fingerprint string   `json:"fingerprint"`
		Blockers    []string `json:"blockers"`
	}
	if receipt.Operation.Type != "applicationLifecycle.retire" || receipt.Operation.State != "succeeded" ||
		receipt.Stage != "deleted" || applicationID == "" || receipt.ApplicationID != applicationID ||
		stackID == "" || receipt.StackID != stackID || json.Unmarshal(receipt.Retirement, &plan) != nil ||
		plan.Fingerprint == "" || plan.Blockers == nil || len(plan.Blockers) != 0 {
		return failure(http.StatusConflict, "retirement_not_confirmed")
	}
	return nil
}

func (r ConsoleCreation) validState(state string) bool {
	if r.StackID != "" && r.SourceRepositoryID == "" || r.SourceRepositoryID != "" && r.ApplicationID == "" {
		return false
	}
	switch r.Stage {
	case "pending":
		return state == "pending"
	case "application":
		return state == "running"
	case "source":
		return state == "running" && r.ApplicationID != ""
	case "stack":
		return state == "running" && r.SourceRepositoryID != ""
	case "access":
		return state == "running" && r.StackID != ""
	case "blocked":
		return state == "failed"
	case "ready":
		return state == "succeeded" && r.StackID != ""
	default:
		return false
	}
}

// VerifyConsoleApplication checks the live identity, not a display name or a
// match discovered by listing applications. The caller must also match the stack.
func (c *Client) VerifyConsoleApplication(ctx context.Context, bearer, id, name string) error {
	path, err := resourcePath(c.prefix+"/applications", id)
	if err != nil {
		return err
	}
	var app struct {
		ID          string `json:"id"`
		ProjectID   string `json:"projectId"`
		Name        string `json:"name"`
		Deleting    bool   `json:"deleting"`
		PendingSync bool   `json:"pendingSync"`
	}
	if _, err := c.json(ctx, bearer, http.MethodGet, path, "", "", nil, &app); err != nil {
		return err
	}
	if app.ProjectID != c.project || app.ID != id || app.Name != name || app.Deleting || app.PendingSync {
		return failure(http.StatusConflict, "application_mismatch")
	}
	return nil
}
