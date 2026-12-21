package api

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/appthrust/appserver-go/appserver/link"
)

// The tag is the platform's revision binding, not an untagged Service name.
var sharedDirectoryOrigin = regexp.MustCompile(`^https://sh-[0-9a-f]{20}-[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.svc\.cluster\.local:8443$`)

// SharedDirectoryTransport only accepts the immutable injected origin. The
// independently projected grant must also match it on every request.
func SharedDirectoryTransport(origin string) (http.RoundTripper, error) {
	if !sharedDirectoryOrigin.MatchString(origin) {
		return nil, errors.New("BUILDER_CONSOLE_DIRECTORY_URL must be a revision-tagged Shared HTTPS origin on port 8443")
	}
	return &sharedDirectoryTransport{
		host: strings.TrimPrefix(origin, "https://"), dir: "/var/run/appthrust/shared-http",
		dial: (&net.Dialer{}).DialContext,
	}, nil
}

type sharedDirectoryTransport struct {
	host string
	dir  string
	dial func(context.Context, string, string) (net.Conn, error)

	mu          sync.Mutex
	fingerprint [3][sha256.Size]byte
	client      *tls.Certificate
	transport   *http.Transport
}

func (t *sharedDirectoryTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Scheme != "https" || r.URL.Host != t.host || r.URL.User != nil || r.URL.Opaque != "" || (r.Host != "" && r.Host != t.host) || r.Header.Get("Upgrade") != "" {
		return rejectDirectoryRequest(r)
	}
	transport := t.current()
	if transport == nil {
		return rejectDirectoryRequest(r)
	}
	resp, err := transport.RoundTrip(r)
	if err != nil {
		return nil, link.ErrUnavailable
	}
	// Do not expose redirects to either the SDK or the browser. Conditional
	// Directory GETs may still use the SDK's authenticated ETag revalidation.
	if resp.StatusCode >= 300 && resp.StatusCode < 400 && resp.StatusCode != http.StatusNotModified {
		resp.Body.Close()
		return nil, link.ErrUnavailable
	}
	return resp, nil
}

func rejectDirectoryRequest(r *http.Request) (*http.Response, error) {
	if r.Body != nil {
		r.Body.Close()
	}
	return nil, link.ErrUnavailable
}

func (t *sharedDirectoryTransport) current() *http.Transport {
	t.mu.Lock()
	defer t.mu.Unlock()
	// Kubernetes replaces the whole Secret generation atomically. Fence the
	// reads with the origin inode so a swap cannot mix two generations.
	path := filepath.Join(t.dir, "origin")
	before, err := os.Stat(path)
	if err != nil {
		return nil
	}
	origin, err := os.ReadFile(path)
	if err != nil || string(origin) != "https://"+t.host {
		return nil
	}
	cert, certErr := os.ReadFile(filepath.Join(t.dir, "tls.crt"))
	key, keyErr := os.ReadFile(filepath.Join(t.dir, "tls.key"))
	ca, caErr := os.ReadFile(filepath.Join(t.dir, "ca.crt"))
	after, err := os.Stat(path)
	if certErr != nil || keyErr != nil || caErr != nil || err != nil || !os.SameFile(before, after) {
		return nil
	}
	fingerprint := [3][sha256.Size]byte{sha256.Sum256(cert), sha256.Sum256(key), sha256.Sum256(ca)}
	if t.transport == nil || t.fingerprint != fingerprint {
		pair, err := tls.X509KeyPair(cert, key)
		roots := x509.NewCertPool()
		if err != nil || pair.Leaf == nil || !roots.AppendCertsFromPEM(ca) {
			return nil
		}
		t.client = &pair
		t.fingerprint = fingerprint
		t.transport = t.newTransport(&pair, roots)
	}
	now := time.Now()
	if now.Before(t.client.Leaf.NotBefore) || !now.Before(t.client.Leaf.NotAfter) {
		return nil
	}
	return t.transport
}

func (t *sharedDirectoryTransport) newTransport(pair *tls.Certificate, roots *x509.CertPool) *http.Transport {
	// A fresh handshake also enforces peer expiry and gateway revocation
	// after idle, and precludes retries of writes on a stale pooled socket.
	return &http.Transport{DisableKeepAlives: true, DialTLSContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		raw, err := t.dial(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		requested := false
		conn := tls.Client(raw, &tls.Config{
			ServerName: strings.TrimSuffix(t.host, ":8443"), RootCAs: roots, MinVersion: tls.VersionTLS12,
			GetClientCertificate: func(*tls.CertificateRequestInfo) (*tls.Certificate, error) {
				requested = true
				return pair, nil
			},
		})
		if err := conn.HandshakeContext(ctx); err != nil || !requested {
			raw.Close()
			return nil, link.ErrUnavailable
		}
		return conn, nil
	}}
}
