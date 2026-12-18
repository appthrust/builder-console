package buildsession

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestAIAdmissionRequiresCurrentCompleteDecision(t *testing.T) {
	for _, tc := range []struct {
		name, response string
		legacy, scoped bool
		failure        bool
	}{
		{"both", `{"canCreate":true,"canImprove":true,"canProposeLegacy":true}`, true, true, false},
		{"scoped only", `{"canCreate":false,"canImprove":true,"canProposeLegacy":false}`, false, true, false},
		{"proposer", `{"canCreate":false,"canImprove":false,"canProposeLegacy":true}`, true, false, false},
		{"creation only", `{"canCreate":true,"canImprove":false,"canProposeLegacy":false}`, false, false, false},
		{"missing route", `{"canImprove":true}`, false, false, true},
		{"wrong shape", `{"canImprove":true,"canProposeLegacy":"true"}`, false, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				require.Equal(t, "GET", r.Method)
				require.Equal(t, "/api/v1/projects/project/application-drafts/capabilities?stackID=quotes", r.URL.RequestURI())
				require.Equal(t, "bEaReR exact", r.Header.Get("Authorization"))
				_, _ = w.Write([]byte(tc.response))
			}))
			t.Cleanup(upstream.Close)
			client, err := NewClient(upstream.URL, "project", nil)
			require.NoError(t, err)
			legacy, scoped, err := client.ImprovementAccess(t.Context(), "bEaReR exact", "quotes")
			if tc.failure {
				var failure *Failure
				require.ErrorAs(t, err, &failure)
				require.Equal(t, 503, failure.Status)
			} else {
				require.NoError(t, err)
			}
			require.Equal(t, tc.legacy, legacy)
			require.Equal(t, tc.scoped, scoped)
		})
	}
}

func TestAILegacyEngineCannotConsumeScopedGrant(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/api/v1/projects/project/access", r.URL.Path)
		_, _ = w.Write([]byte(`{"projectId":"project","member":true,"actions":["project.read","application.create","project.workload.read","project.compute.read","project.compute.write"]}`))
	}))
	t.Cleanup(server.Close)
	client, err := NewClient(server.URL, "project", nil)
	require.NoError(t, err)
	require.NoError(t, client.AuthorizeLegacy(t.Context(), "Bearer caller", false))
	var denied *Failure
	require.ErrorAs(t, client.AuthorizeLegacy(t.Context(), "Bearer caller", true), &denied)
	require.Equal(t, 403, denied.Status)
}
