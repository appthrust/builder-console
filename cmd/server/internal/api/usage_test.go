package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/appserver-go/appserver/identity"
	"github.com/appthrust/appserver-go/appserver/requestlog"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/stretchr/testify/require"
)

// Compare the entire emitted record, including every zero and the field
// allowlist. No request, user, target, body or diagnostic data belongs here.
func requireLegacyUsage(t *testing.T, out *interruptibleUsageLog, since time.Time, want map[string]legacyAccessCounts) {
	t.Helper()
	synctest.Wait()
	operations := make(map[string]any)
	for _, name := range []string{"mine", "create", "pending", "history", "approve", "decline"} {
		c := want[name]
		operations[name] = map[string]uint64{"attempts": c.Attempts, "ok": c.OK, "refused": c.Refused, "failed": c.Failed}
	}
	expected, err := json.Marshal(map[string]any{
		"service": "builder-console", "msg": "legacy_access_usage", "since": since, "ts": time.Now().UTC(), "operations": operations,
	})
	require.NoError(t, err)
	require.JSONEq(t, string(expected), out.take())
}

func TestLegacyAccessUsageIntegration(t *testing.T) {
	h := newHarness(t)
	usage := newLegacyAccessUsage()
	h.server.Config.Handler.(*API).legacyUsage = usage
	app := createRequestTestApp(h, createTestGroup(h, "requests", nil), "Private app")
	path := appRequestPath(app)
	call[myAccessRequestResponse](h, "requester", "GET", "/access-requests/mine?appName="+*app.AppName, nil, 200)
	missing := call[myAccessRequestResponse](h, "requester", "GET", "/access-requests/mine?appName=hidden-target", nil, 200)
	require.False(t, missing.Exists)
	call[httpx.Error](h, "", "POST", "/access-requests", nil, 401)
	requestTestAccess(h, "requester", app, "Private request note", 201)
	requestTestAccess(h, "requester", app, "Repeated request", 200)
	requests := call[[]domain.AppAccessRequest](h, "editor", "GET", path, nil, 200)
	require.Len(t, requests, 1)
	decision := path + "/" + requests[0].ID
	call[httpx.Error](h, "requester", "POST", decision+"/approve", nil, 403)
	call[accessRequestDecision](h, "editor", "POST", decision+"/decline", nil, 200)
	call[httpx.Error](h, "editor", "POST", decision+"/decline", nil, 409)
	requestTestAccess(h, "requester", app, "Another note", 201)
	pending := call[[]domain.AppAccessRequest](h, "editor", "GET", "/access-requests?status=pending", nil, 200)
	require.Len(t, pending, 1)
	call[accessRequestDecision](h, "editor", "POST", path+"/"+pending[0].ID+"/approve", nil, 200)
	h.failed.Store(true)
	call[httpx.Error](h, "uncached", "GET", "/access-requests?status=pending", nil, 502)

	// Only the reporter runs on the virtual clock, never the database or network.
	synctest.Test(t, func(t *testing.T) {
		var out interruptibleUsageLog
		go usage.log(t.Context(), &out)
		requireLegacyUsage(t, &out, time.Now().UTC(), map[string]legacyAccessCounts{
			"mine":    {Attempts: 2, OK: 1, Refused: 1},
			"create":  {Attempts: 4, OK: 3, Refused: 1},
			"pending": {Attempts: 2, OK: 1, Failed: 1},
			"history": {Attempts: 1, OK: 1},
			"approve": {Attempts: 2, OK: 1, Refused: 1},
			"decline": {Attempts: 2, OK: 1, Refused: 1},
		})
	})
}

func TestLegacyAccessUsageUnavailable(t *testing.T) {
	usage := newLegacyAccessUsage()
	noDirectory := New(nil, nil, nil, nil, "")
	noDirectory.legacyUsage = usage
	for _, handler := range []http.Handler{usage.unavailable(), noDirectory} {
		for _, route := range []struct{ method, path string }{
			{"POST", "/api/console/apps/private-app/access-requests/private-id/approve"},
			{"GET", "/api/console/apps/by-path/access-requests"},
		} {
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, httptest.NewRequest(route.method, route.path, nil))
			require.Equal(t, 503, w.Code)
		}
	}
	synctest.Test(t, func(t *testing.T) {
		var out interruptibleUsageLog
		go usage.log(t.Context(), &out)
		requireLegacyUsage(t, &out, time.Now().UTC(), map[string]legacyAccessCounts{"approve": {Attempts: 2, Failed: 2}})
	})
}

type heldLegacyResponse struct {
	*httptest.ResponseRecorder
	resume <-chan struct{}
}

func (w heldLegacyResponse) WriteHeader(status int) {
	<-w.resume
	w.ResponseRecorder.WriteHeader(status)
}

type interruptibleUsageLog struct {
	mu     sync.Mutex
	output bytes.Buffer
	down   bool
}

func (w *interruptibleUsageLog) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.down {
		return 0, io.ErrClosedPipe
	}
	return w.output.Write(p)
}

func (w *interruptibleUsageLog) take() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	data := w.output.String()
	w.output.Reset()
	return data
}

func (w *interruptibleUsageLog) setDown(down bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.down = down
}

func TestLegacyAccessUsageCoverage(t *testing.T) {
	auth, err := identity.New(identity.Trust{})
	require.NoError(t, err)
	a := New(nil, auth, nil, directoryLinks("http://127.0.0.1:1", ""), "")
	a.legacyUsage = newLegacyAccessUsage()
	synctest.Test(t, func(t *testing.T) {
		var out interruptibleUsageLog
		ctx, stop := context.WithCancel(t.Context())
		defer stop()
		started := time.Now().UTC()
		go a.legacyUsage.log(ctx, &out)
		requireLegacyUsage(t, &out, started, nil)

		// These Platform operations normally bypass the Console entirely. Even
		// when delivered to its catch-all, they must not count as legacy use.
		for _, route := range []struct{ method, path string }{
			{"GET", "/api/v1/application-access-requests?target=private-target"},
			{"POST", "/api/v1/projects/private/applications/app/access/requests/private-id/approve"},
			{"GET", "/api/console/apps/by-path/access-requests"},
		} {
			w := httptest.NewRecorder()
			a.ServeHTTP(w, httptest.NewRequest(route.method, route.path, nil))
			require.Equal(t, 401, w.Code)
		}
		time.Sleep(time.Minute) // synctest advances virtual time only.
		requireLegacyUsage(t, &out, started, nil)

		// A refusal spanning a sample boundary is already an attempt, not
		// a zero-use interval. HEAD uses the same route as GET.
		var requestLog bytes.Buffer
		handler := requestlog.Wrap(a, requestlog.Options{Service: "builder-console", Output: &requestLog})
		hold, resume := context.WithCancel(t.Context())
		defer resume()
		w := heldLegacyResponse{httptest.NewRecorder(), hold.Done()}
		r := httptest.NewRequest("HEAD", "/api/console/apps/private-app/access-requests", nil)
		r.Header.Set("X-Request-Id", "private-correlation")
		r.Header.Set("Cookie", "session=private-cookie")
		go handler.ServeHTTP(w, r)
		synctest.Wait()
		time.Sleep(time.Minute)
		requireLegacyUsage(t, &out, started, map[string]legacyAccessCounts{"history": {Attempts: 1}})
		resume()
		synctest.Wait()
		require.Equal(t, 401, w.Code)
		require.Contains(t, requestLog.String(), `"error_code":"unauthenticated"`)
		time.Sleep(time.Minute)
		history := map[string]legacyAccessCounts{"history": {Attempts: 1, Refused: 1}}
		requireLegacyUsage(t, &out, started, history)

		// A failed write breaks observation, not the process counters.
		out.setDown(true)
		time.Sleep(time.Minute)
		synctest.Wait()
		require.Empty(t, out.take())
		out.setDown(false)
		time.Sleep(time.Minute)
		requireLegacyUsage(t, &out, time.Now().UTC(), history)

		stop()
		synctest.Wait()
		time.Sleep(time.Minute)
		require.Empty(t, out.take())
		restarted := time.Now().UTC()
		go newLegacyAccessUsage().log(t.Context(), &out)
		requireLegacyUsage(t, &out, restarted, nil)
	})
}
