package main

import (
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestSharedHTTPProtocols(t *testing.T) {
	for _, mode := range []string{"", "true", "1"} {
		t.Run("mode="+mode, func(t *testing.T) {
			t.Setenv("APPTHRUST_SHARED_HTTP", mode)
			server := newServer(":0", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Observed-Protocol", r.Proto)
			}))
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			require.NoError(t, err)
			defer server.Close()
			go server.Serve(listener)
			for _, h2c := range []bool{false, true} {
				protocols := new(http.Protocols)
				protocols.SetHTTP1(!h2c)
				protocols.SetUnencryptedHTTP2(h2c)
				client := &http.Client{Transport: &http.Transport{Protocols: protocols}, Timeout: 2 * time.Second}
				defer client.CloseIdleConnections()
				req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+listener.Addr().String()+"/healthz", nil)
				require.NoError(t, err)
				response, err := client.Do(req)
				if h2c && mode != "1" {
					require.Error(t, err)
					continue
				}
				require.NoError(t, err)
				response.Body.Close()
				want := "HTTP/1.1"
				if h2c {
					want = "HTTP/2.0"
				}
				require.Equal(t, want, response.Header.Get("Observed-Protocol"))
			}
		})
	}
}
