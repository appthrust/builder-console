package api

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/appthrust/appserver-go/appserver/identity"
	"github.com/appthrust/appserver-go/appserver/platformclient"
	"github.com/stretchr/testify/require"
)

func TestAIProxyNeverPublishesUnresolvedTargets(t *testing.T) {
	for _, tc := range []struct{ name, path, document string }{
		{"other project", "application-drafts/work", `{"id":"work","projectId":"other","intent":"private"}`},
		{"other draft", "application-drafts/work", `{"id":"other","projectId":"pj-test","intent":"private"}`},
		{"missing stack", "application-drafts/work", `{"id":"work","projectId":"pj-test","kind":"improvement","scopedAI":true,"intent":"private"}`},
		{"unknown purpose", "dev-workspaces/work", `{"id":"work","projectId":"pj-test","scopedAI":true,"scopedAIPurpose":"unknown","details":"private"}`},
		{"missing origin", "source-change-proposals/work", `{"id":"work","projectId":"pj-test","scopedAI":true,"proposer":"editor","description":"private"}`},
		{"mixed list", "application-drafts", `{"data":[{"id":"one","projectId":"pj-test","intent":"private"},{"id":"two","projectId":"pj-test","scopedAI":true}],"meta":{"total":2}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			auth, err := identity.New(identity.Trust{})
			require.NoError(t, err)
			a := New(nil, auth, func() *platformclient.Client {
				return platformclient.New("http://127.0.0.1", "pj-test")
			}, nil, "")
			installAIPlatform(t, a, &aiPlatform{documents: map[string]string{tc.path: tc.document}})
			proxy := WithConsoleAuthority(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
				t.Fatal("unresolved target reached the proxy")
			}), "pj-test", func() *API { return a })
			w := httptest.NewRecorder()
			r := httptest.NewRequest("GET", aiPrefix+tc.path, nil)
			r.Header.Set("Authorization", buildBearer("editor"))
			proxy.ServeHTTP(w, r)
			require.Equal(t, 503, w.Code)
			require.NotContains(t, w.Body.String(), "private")
			require.Empty(t, w.Header().Get("ETag"))
		})
	}
}
