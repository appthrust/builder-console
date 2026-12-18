package store

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"math/big"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func testCustodyCA(t *testing.T, change func(*x509.Certificate)) (*x509.Certificate, ed25519.PrivateKey) {
	t.Helper()
	public, key, err := ed25519.GenerateKey(rand.Reader)
	require.NoError(t, err)
	now := time.Now()
	ca := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Console test CA"},
		NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	if change != nil {
		change(ca)
	}
	der, err := x509.CreateCertificate(rand.Reader, ca, ca, public, key)
	require.NoError(t, err)
	parsed, err := x509.ParseCertificate(der)
	require.NoError(t, err)
	return parsed, key
}

func custodyPEM(der []byte) []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func custodyCAFile(t *testing.T, data []byte) *os.File {
	t.Helper()
	path := filepath.Join(t.TempDir(), "ca.crt")
	require.NoError(t, os.WriteFile(path, data, 0600))
	file, err := os.Open(path)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, file.Close()) })
	return file
}

func TestCustodyReceiptSizeAndEncoding(t *testing.T) {
	ids := [2]uuid.UUID{uuid.New(), uuid.New()}
	prefix := ids[0].String() + ":" + ids[1].String() + ":separate-source-custody:ok:"
	// Size a noncritical extension so the last fitting base64 quantum and
	// the first overflowing one both contain otherwise valid certificates.
	padded := func(size int) []byte {
		ca, _ := testCustodyCA(t, func(c *x509.Certificate) {
			c.ExtraExtensions = []pkix.Extension{{Id: []int{1, 2, 3, 4}, Value: make([]byte, size)}}
		})
		return ca.Raw
	}
	overhead := len(padded(1024)) - 1024
	limit := (4096 - len(prefix)) / 4 * 3
	for _, n := range []int{limit - 2, limit - 1, limit} {
		der := padded(n - overhead)
		require.Len(t, der, n)
		trust, err := readCustodyTrust(custodyCAFile(t, custodyPEM(der)), ids, "separate-source-custody")
		require.NoError(t, err)
		require.Equal(t, prefix+base64.StdEncoding.EncodeToString(der), trust.receipt)
	}
	oversize := padded(limit + 1 - overhead)
	require.Len(t, oversize, limit+1)
	trust, err := readCustodyTrust(custodyCAFile(t, custodyPEM(oversize)), ids, "separate-source-custody")
	require.ErrorIs(t, err, errCustodyTrust)
	require.Nil(t, trust)
}

func TestCustodyReceiptRejectsUntrustedBundles(t *testing.T) {
	ca, _ := testCustodyCA(t, nil)
	cert := custodyPEM(ca.Raw)
	key := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: []byte("never disclose")})
	badSignature := bytes.Clone(ca.Raw)
	badSignature[len(badSignature)-1] ^= 1
	bundles := map[string][]byte{
		"key first":      bytes.Join([][]byte{key, cert}, nil),
		"key last":       bytes.Join([][]byte{cert, key}, nil),
		"second CA":      bytes.Repeat(cert, 2),
		"malformed lead": append([]byte("-----BEGIN CERTIFICATE-----\n!\n"), cert...),
		"junk prefix":    append([]byte("not a certificate\n"), cert...),
		"junk suffix":    append(bytes.Clone(cert), 'x'),
		"headers":        pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Headers: map[string]string{"X": "extra"}, Bytes: ca.Raw}),
		"trailing DER":   custodyPEM(append(bytes.Clone(ca.Raw), 0)),
		"bad signature":  custodyPEM(badSignature),
		"excess padding": append(bytes.Clone(cert), bytes.Repeat([]byte(" "), 8192)...),
	}
	for name, change := range map[string]func(*x509.Certificate){
		"leaf":    func(c *x509.Certificate) { c.IsCA = false },
		"no sign": func(c *x509.Certificate) { c.KeyUsage = x509.KeyUsageDigitalSignature },
		"expired": func(c *x509.Certificate) { c.NotAfter = time.Now().Add(-time.Minute) },
		"future":  func(c *x509.Certificate) { c.NotBefore = time.Now().Add(time.Minute) },
		"critical": func(c *x509.Certificate) {
			c.ExtraExtensions = []pkix.Extension{{Id: []int{1, 2, 3, 4}, Critical: true, Value: []byte{5, 0}}}
		},
	} {
		invalid, _ := testCustodyCA(t, change)
		bundles[name] = custodyPEM(invalid.Raw)
	}
	for name, data := range bundles {
		t.Run(name, func(t *testing.T) {
			trust, err := readCustodyTrust(custodyCAFile(t, data), [2]uuid.UUID{uuid.New(), uuid.New()}, "separate-source-custody")
			require.Nil(t, trust)
			require.ErrorIs(t, err, errCustodyTrust)
		})
	}
}

func TestCustodyTrustRejectsChangesThroughCommit(t *testing.T) {
	ca, _ := testCustodyCA(t, nil)
	data := custodyPEM(ca.Raw)
	for _, replace := range []bool{false, true} {
		file := custodyCAFile(t, data)
		trust, err := readCustodyTrust(file, [2]uuid.UUID{uuid.New(), uuid.New()}, "separate-source-custody")
		require.NoError(t, err)
		require.True(t, trust.current())
		if replace {
			// Even an identical replacement is a different projected file.
			require.NoError(t, os.WriteFile(file.Name()+".new", data, 0600))
			require.NoError(t, os.Rename(file.Name()+".new", file.Name()))
		} else {
			changed := bytes.Clone(data)
			changed[50] ^= 1
			require.NoError(t, os.WriteFile(file.Name(), changed, 0600))
		}
		require.False(t, trust.current())
	}
}

func TestCustodyTLSRequiresPinnedCAAndPeerName(t *testing.T) {
	ca, signer := testCustodyCA(t, nil)
	trust, err := readCustodyTrust(custodyCAFile(t, custodyPEM(ca.Raw)), [2]uuid.UUID{uuid.New(), uuid.New()}, "separate-source-custody")
	require.NoError(t, err)
	const primary = "builder-console-database-rw.tenant.svc"
	const replica = "builder-console-database-ro.tenant.svc"
	leaf := &x509.Certificate{
		SerialNumber: big.NewInt(2), DNSNames: []string{primary, replica},
		NotBefore: ca.NotBefore, NotAfter: ca.NotAfter, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	public, key, err := ed25519.GenerateKey(rand.Reader)
	require.NoError(t, err)
	der, err := x509.CreateCertificate(rand.Reader, leaf, ca, public, signer)
	require.NoError(t, err)
	server := httptest.NewUnstartedServer(nil)
	server.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	server.StartTLS()
	defer server.Close()
	dial := func(cfg *tls.Config, host string) error {
		cfg.ServerName = host
		dialer := tls.Dialer{Config: cfg}
		conn, err := dialer.DialContext(t.Context(), "tcp", server.Listener.Addr().String())
		if err != nil {
			return err
		}
		return conn.Close()
	}
	require.NoError(t, dial(trust.tlsConfig(), primary))
	require.NoError(t, dial(trust.tlsConfig(), replica))
	require.Error(t, dial(trust.tlsConfig(), "builder-console-database-rw.other.svc"))
	other, _ := testCustodyCA(t, nil)
	otherTrust, err := readCustodyTrust(custodyCAFile(t, custodyPEM(other.Raw)), [2]uuid.UUID{uuid.New(), uuid.New()}, "separate-source-custody")
	require.NoError(t, err)
	// A driver-supplied ambient pool must not authorize an unrelated root.
	ambient := otherTrust.tlsConfig()
	ambient.RootCAs.AddCert(ca)
	require.ErrorIs(t, dial(ambient, primary), errCustodyTrust)
}
