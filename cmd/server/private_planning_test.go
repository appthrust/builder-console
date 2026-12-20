package main

import (
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/appthrust/appserver-go/appserver/identity"
	"github.com/appthrust/builder-console/cmd/server/internal/api"
	"github.com/appthrust/builder-console/cmd/server/internal/buildsession"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestPrivatePlanProxyPreservesOwnerPreconditions(t *testing.T) {
	const collection = "/api/v1/projects/pj-test/application-drafts"
	const detail = collection + "/draft"
	const owner = `"projectId":"pj-test","ownerIdentity":{"issuer":"issuer","subject":"creator"}`
	const plan = `{"id":"draft",` + owner + `,"planningOnly":true,"kind":"creation","intent":"private"}`
	// Platform also permits an implicit creation kind throughout the transition.
	const scoped = `{"id":"draft",` + owner + `,"scopedAI":true,"intent":"revised"}`
	const page = `{"data":[{"id":"other",` + owner + `,"planningOnly":true},` + scoped + `],"meta":{"total":2}}`
	const stale = `{"error":{"code":"failed_precondition","details":{"reason":"DraftVersionChanged"}}}`
	const question = `{"kind":"conversation","message":"What is missing?"}`
	claims := base64.RawURLEncoding.EncodeToString([]byte(`{"iss":"issuer","sub":"creator","email":"creator@example.test"}`))
	bearer := "Bearer eyJhbGciOiJub25lIn0." + claims + "."
	auth, err := identity.New(identity.Trust{})
	require.NoError(t, err)
	for _, tc := range []struct {
		name, method, path, current, input, match string
		status                                    int
		response, etag                            string
	}{
		{"save", "POST", collection, "", `{"kind":"creation","planningOnly":true,"intent":"private"}`, "", 201, plan, `"saved"`},
		{"read", "GET", detail, plan, "", "", 200, plan, `"live"`},
		{"list", "GET", collection, page, "", "", 200, page, ""},
		{"edit", "PATCH", detail, plan, `{"intent":"revised"}`, `"live"`, 200, `{"id":"draft","planningOnly":true,"intent":"revised"}`, `"edited"`},
		{"consult", "POST", detail + "/conversation-turns", plan, question, `"live"`, 202, `{"id":"turn"}`, `"consulted"`},
		{"transition", "PATCH", detail, plan, `{"startImplementation":true}`, `"live"`, 200, scoped, `"approved"`},
		{"reopen", "GET", detail, scoped, "", "", 200, scoped, `"live"`},
		{"generate", "POST", detail + "/creation-plan-generations", scoped, `{}`, `"live"`, 202, `{"id":"generation"}`, `"started"`},
		{"stale consultation", "POST", detail + "/conversation-turns", scoped, question, `"before-transition"`, 412, stale, `"live"`},
		{"stale generation", "POST", detail + "/creation-plan-generations", scoped, `{}`, `"approved"`, 412, stale, `"live"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				assert.Equal(t, bearer, r.Header.Get("Authorization"))
				assert.Empty(t, r.Header.Get("Cookie"))
				assert.Empty(t, r.Header.Values(buildsession.RequireLegacyHeader))
				w.Header().Set("Content-Type", "application/json")
				if r.Method == "GET" {
					// The only authority read is the exact live Platform document.
					path := detail
					if tc.method == "GET" {
						path = tc.path
					}
					assert.Equal(t, path, r.URL.Path)
					assert.Empty(t, r.Header.Get("If-Match"))
					w.Header().Set("ETag", `"live"`)
					_, _ = io.WriteString(w, tc.current)
					return
				}
				assert.Equal(t, tc.method, r.Method)
				assert.Equal(t, tc.path, r.URL.Path)
				assert.Equal(t, tc.match, r.Header.Get("If-Match"))
				assert.Equal(t, "owner-request", r.Header.Get("Idempotency-Key"))
				body, err := io.ReadAll(r.Body)
				assert.NoError(t, err)
				assert.JSONEq(t, tc.input, string(body))
				w.Header().Set("ETag", tc.etag)
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.response)
			}))
			t.Cleanup(upstream.Close)
			client, err := buildsession.NewClient(upstream.URL, "pj-test", nil)
			require.NoError(t, err)
			console := api.New(nil, auth, client.FreshProjectClient, nil, "")
			console.ConfigureConsoleAuthority(client)
			handler, err := newHandler(t.TempDir(), upstream.URL, "pj-test", console, nil)
			require.NoError(t, err)
			r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.input))
			r.Header.Set("Authorization", bearer)
			r.Header.Set("Cookie", "private=cookie")
			if tc.input != "" {
				r.Header.Set("Content-Type", "application/json")
				r.Header.Set("Idempotency-Key", "owner-request")
			}
			if tc.match != "" {
				r.Header.Set("If-Match", tc.match)
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			require.Equal(t, tc.status, w.Code, w.Body.String())
			require.Equal(t, "no-store", w.Header().Get("Cache-Control"))
			require.Equal(t, tc.etag, w.Header().Get("ETag"))
			require.JSONEq(t, tc.response, w.Body.String())
		})
	}
}
