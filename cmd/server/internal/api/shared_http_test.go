package api

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/appthrust/appserver-go/appserver/link"
	"github.com/stretchr/testify/require"
)

const sharedHost = "sh-0123456789abcdefabcd-directory.project.svc.cluster.local"
const sharedOrigin = "https://" + sharedHost + ":8443"

func TestSharedDirectoryOrigin(t *testing.T) {
	for _, origin := range []string{
		"", "http://" + sharedHost + ":8443", "https://" + sharedHost, "https://" + sharedHost + ":443",
		"https://directory.project.svc.cluster.local:8443", "https://user@" + sharedHost + ":8443",
		strings.Replace(sharedOrigin, "0123", "012g", 1), strings.Replace(sharedOrigin, "directory", strings.Repeat("a", 40), 1),
		strings.Replace(sharedOrigin, ".project", ".-project", 1), strings.Replace(sharedOrigin, ".project", ".more.project", 1),
		sharedOrigin + "/", sharedOrigin + "?", sharedOrigin + "#", sharedOrigin + "\n",
	} {
		_, err := SharedDirectoryTransport(origin)
		require.Error(t, err, origin)
	}
}

type sharedIdentity struct {
	cert, key []byte
	pair      tls.Certificate
}

func testSharedIdentity(t *testing.T, name string, expiry time.Time) sharedIdentity {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	require.NoError(t, err)
	cert := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: name}, DNSNames: []string{name},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: expiry, KeyUsage: x509.KeyUsageDigitalSignature,
	}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, public, private)
	require.NoError(t, err)
	key, err := x509.MarshalPKCS8PrivateKey(private)
	require.NoError(t, err)
	id := sharedIdentity{cert: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), key: pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: key})}
	id.pair, err = tls.X509KeyPair(id.cert, id.key)
	require.NoError(t, err)
	return id
}

func TestSharedDirectoryRotation(t *testing.T) {
	expires := time.Now().Add(time.Hour)
	gateway := testSharedIdentity(t, sharedHost, expires)
	first := testSharedIdentity(t, "first", expires)
	second := testSharedIdentity(t, "second", expires)
	clients := x509.NewCertPool()
	require.True(t, clients.AppendCertsFromPEM(first.cert))
	require.True(t, clients.AppendCertsFromPEM(second.cert))
	var calls atomic.Int32
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Host != sharedHost+":8443" || r.URL.Path != "/api/directory/v1/groups" || r.Header.Get("Authorization") != "Bearer user" {
			t.Error("unexpected Directory request")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if r.URL.Query().Has("redirect") {
			http.Redirect(w, r, "/api/directory/v1/groups", http.StatusTemporaryRedirect)
			return
		}
		_, _ = w.Write([]byte(`{"items":[{"id":"` + r.TLS.PeerCertificates[0].Subject.CommonName + `"}]}`))
	}))
	server.TLS = &tls.Config{Certificates: []tls.Certificate{gateway.pair}, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: clients}
	server.StartTLS()
	defer server.Close()

	rt, err := SharedDirectoryTransport(sharedOrigin)
	require.NoError(t, err)
	transport := rt.(*sharedDirectoryTransport)
	transport.dir = t.TempDir()
	transport.dial = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr != sharedHost+":8443" {
			t.Errorf("unexpected dial address %q", addr)
		}
		return (&net.Dialer{}).DialContext(ctx, network, server.Listener.Addr().String())
	}
	put := func(name string, value []byte) {
		t.Helper()
		require.NoError(t, os.WriteFile(filepath.Join(transport.dir, name), value, 0600))
	}
	install := func(id sharedIdentity) {
		put("tls.crt", id.cert)
		put("tls.key", id.key)
	}
	put("origin", []byte(sharedOrigin))
	put("ca.crt", gateway.cert)
	install(first)
	resolver := link.NewResolver(nil, "builder-console", func(string) (string, bool) { return sharedOrigin, true }, map[string]link.Required{"directory": {URLEnv: "DIRECTORY"}})
	a := New(nil, nil, nil, NewLinks(resolver, rt), "")
	proxy := func(query string, status int) string {
		t.Helper()
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodGet, "/api/console/directory/groups"+query, nil)
		r.Header.Set("Authorization", "Bearer user")
		a.ServeHTTP(w, r)
		require.Equal(t, status, w.Code)
		require.Empty(t, w.Header().Get("Location"))
		return w.Body.String()
	}
	groups, err := a.directoryView(false).Groups(t.Context(), "Bearer user")
	require.NoError(t, err)
	require.Equal(t, "first", groups[0].ID)
	require.Contains(t, proxy("", 200), `"first"`)
	install(second)
	require.Contains(t, proxy("", 200), `"second"`)
	groups, err = a.directoryView(false).Groups(t.Context(), "Bearer user")
	require.NoError(t, err)
	require.Equal(t, "second", groups[0].ID)
	proxy("?redirect", 503)
	require.Equal(t, int32(5), calls.Load())

	for _, origin := range []string{"http://" + sharedHost + ":8443", strings.Replace(sharedOrigin, "project", "other", 1)} {
		r, err := http.NewRequest(http.MethodGet, origin+"/api/directory/v1/groups", nil)
		require.NoError(t, err)
		_, err = rt.RoundTrip(r)
		require.Error(t, err)
	}
	put("ca.crt", first.cert)
	proxy("", 503)
	put("ca.crt", gateway.cert)
	put("tls.key", first.key)
	proxy("", 503)
	install(testSharedIdentity(t, "untrusted", expires))
	proxy("", 503)
	install(testSharedIdentity(t, "expired", time.Now().Add(-time.Minute)))
	proxy("", 503)
	install(second)
	put("origin", []byte(sharedOrigin+"/"))
	proxy("", 503)
	put("origin", []byte(sharedOrigin))
	require.NoError(t, os.Remove(filepath.Join(transport.dir, "tls.key")))
	_, err = a.directoryView(false).Groups(t.Context(), "Bearer user")
	require.ErrorIs(t, err, link.ErrUnavailable)
	proxy("", 503)
	require.Equal(t, int32(5), calls.Load())
	install(first)
	require.Contains(t, proxy("", 200), `"first"`)

	// A gateway with a valid server certificate but no client challenge must
	// not receive the user's Authorization header.
	oneWay := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("one-way TLS received an HTTP request")
	}))
	oneWay.TLS = &tls.Config{Certificates: []tls.Certificate{gateway.pair}}
	oneWay.StartTLS()
	defer oneWay.Close()
	other, err := SharedDirectoryTransport(sharedOrigin)
	require.NoError(t, err)
	noChallenge := other.(*sharedDirectoryTransport)
	noChallenge.dir = transport.dir
	noChallenge.dial = func(ctx context.Context, network, addr string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, oneWay.Listener.Addr().String())
	}
	r, err := http.NewRequestWithContext(t.Context(), http.MethodGet, sharedOrigin+"/api/directory/v1/groups", nil)
	require.NoError(t, err)
	r.Header.Set("Authorization", "Bearer user")
	_, err = other.RoundTrip(r)
	require.ErrorIs(t, err, link.ErrUnavailable)
}
