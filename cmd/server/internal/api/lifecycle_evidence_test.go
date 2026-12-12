package api

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/builder-console/cmd/server/internal/buildsession"
	"github.com/stretchr/testify/require"
)

// Only builder can read the operation. Both the Application and the Stack
// are readable by any Project member, which is not enough to claim either.
type creationEvidence struct {
	name  string
	fault atomic.Value
}

func newCreationEvidence(h *harness, name string) *creationEvidence {
	h.t.Helper()
	proof := &creationEvidence{name: name}
	proof.fault.Store("")
	upstream := httptest.NewServer(proof)
	h.t.Cleanup(upstream.Close)
	client, err := buildsession.NewClient(upstream.URL, "pj-test", nil)
	require.NoError(h.t, err)
	h.server.Config.Handler.(*API).ConfigureConsoleAuthority(client)
	return proof
}

func (f *creationEvidence) link() map[string]string {
	return map[string]string{"lifecycleOperationId": "op-1"}
}

func (f *creationEvidence) binding() map[string]string {
	return map[string]string{"stackId": "stack-quotes", "appName": f.name, "applicationId": "app-quotes"}
}

func (f *creationEvidence) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	const prefix = "/api/v1/projects/pj-test/"
	const execution = prefix + "application-lifecycle/executions/op-1"
	const retirement = prefix + "application-lifecycle/executions/retire-1"
	if r.Method != http.MethodGet || r.Header.Get("Authorization") == "" || r.Header.Get("Cookie") != "" {
		w.WriteHeader(401)
		return
	}
	fault := f.fault.Load().(string)
	switch r.URL.Path {
	case execution:
		if r.Header.Get("Authorization") != "Bearer "+token("builder") || fault == "expired" {
			w.WriteHeader(404)
			return
		}
		if fault == "operation unavailable" {
			w.WriteHeader(503)
			return
		}
		resource := map[string]any{"kind": "ApplicationLifecycleExecution", "id": "op-1", "projectId": "pj-test", "applicationId": "app-quotes"}
		op := map[string]any{
			"id": "op-1", "type": "applicationLifecycle.create", "state": "succeeded", "writeChannel": "W",
			"resource": resource, "links": map[string]string{"self": execution},
		}
		result := map[string]any{"operation": op, "stage": "ready", "stackId": "stack-quotes", "applicationId": "app-quotes", "sourceRepositoryId": "source-quotes"}
		switch fault {
		case "pending":
			op["state"] = "pending"
			delete(resource, "applicationId")
			result = map[string]any{"operation": op, "stage": "pending"}
		case "stale":
			op["state"], op["reason"] = "failed", "creation_no_longer_bindable"
			delete(resource, "applicationId")
			result = map[string]any{"operation": op, "stage": "blocked"}
		case "cancelled", "wrong cancellation", "cancelling":
			op["state"] = "canceled"
			delete(resource, "applicationId")
			result = map[string]any{"operation": op, "stage": "cancelled"}
			if fault == "wrong cancellation" {
				op["id"] = "op-2"
			}
			if fault == "cancelling" {
				op["state"], result["stage"] = "running", "cancelling"
			}
		case "operation id":
			op["id"] = "op-2"
		case "operation project":
			resource["projectId"] = "pj-other"
		case "operation type":
			op["type"] = "applicationLifecycle.retire"
		case "operation state":
			op["state"] = "running"
		case "operation resource":
			resource["applicationId"] = "other"
		case "operation link":
			op["links"] = map[string]string{"self": "/other"}
		case "operation source":
			delete(result, "sourceRepositoryId")
		case "retirement":
			result["retirement"] = map[string]any{}
		}
		httpx.WriteJSON(w, 200, result)
	case retirement:
		// The successor, not the creator, requested retirement.
		if r.Header.Get("Authorization") != "Bearer "+token("editor") || fault == "expired" {
			w.WriteHeader(404)
			return
		}
		if fault == "unavailable" {
			w.WriteHeader(503)
			return
		}
		resource := map[string]any{"kind": "ApplicationLifecycleExecution", "id": "retire-1", "projectId": "pj-test", "applicationId": "app-quotes"}
		op := map[string]any{
			"id": "retire-1", "type": "applicationLifecycle.retire", "state": "succeeded", "writeChannel": "W",
			"resource": resource, "links": map[string]string{"self": retirement},
		}
		plan := map[string]any{"fingerprint": "approved", "remove": []string{"app-quotes"}, "retain": []string{}, "blockers": []string{}}
		result := map[string]any{"operation": op, "stage": "deleted", "stackId": "stack-quotes", "applicationId": "app-quotes", "retirement": plan}
		switch fault {
		case "retire target":
			resource["applicationId"], result["applicationId"] = "another", "another"
		case "retire stack":
			result["stackId"] = "another"
		case "retire project":
			resource["projectId"] = "pj-other"
		case "retire id":
			resource["id"] = "retire-2"
		case "detach":
			op["type"] = "applicationLifecycle.detach"
		case "deleting":
			result["stage"], op["state"] = "deleting", "running"
		case "failed":
			op["state"] = "failed"
		case "blockers":
			plan["blockers"] = []string{"resource still in use"}
		case "missing plan":
			delete(result, "retirement")
		}
		httpx.WriteJSON(w, 200, result)
	case prefix + "application-stacks/stack-quotes":
		stack := buildsession.ConsoleStack{
			ID: "stack-quotes", ProjectID: "pj-test", ApplicationID: "app-quotes", ApplicationName: f.name,
			SourceKind: "application-source-repository", SourceRepositoryRefName: "source-quotes",
		}
		switch fault {
		case "stack unavailable":
			w.WriteHeader(503)
			return
		case "stack project":
			stack.ProjectID = "pj-other"
		case "stack application":
			stack.ApplicationID = "other"
		case "stack name":
			stack.ApplicationName = "other"
		case "stack source":
			stack.SourceRepositoryRefName = "other"
		case "stack pending":
			stack.PendingSync = true
		}
		httpx.WriteJSON(w, 200, stack)
	case prefix + "applications/app-quotes":
		app := map[string]any{"id": "app-quotes", "name": f.name, "projectId": "pj-test", "uid": "uid-quotes"}
		switch fault {
		case "app unavailable":
			w.WriteHeader(503)
			return
		case "app id":
			app["id"] = "other"
		case "app name":
			app["name"] = "other"
		case "app project":
			app["projectId"] = "pj-other"
		case "app deleting":
			app["deleting"] = true
		}
		httpx.WriteJSON(w, 200, app)
	default:
		w.WriteHeader(404)
	}
}
