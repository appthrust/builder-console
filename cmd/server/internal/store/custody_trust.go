package store

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"io"
	"os"
	"time"

	"github.com/google/uuid"
)

const (
	maxCustodyReceipt = 4096 // Kubernetes termination message limit, in bytes.
	maxCustodyPEM     = 2 * maxCustodyReceipt
)

var errCustodyTrust = errors.New("invalid or changed Console custody CA")

type custodyTrust struct {
	file    *os.File
	info    os.FileInfo
	data    []byte
	ca      *x509.Certificate
	receipt string
}

// Bind the receipt to the offline command before opening either connection.
// The original descriptor stays open through commit, including volume swaps.
func readCustodyTrust(file *os.File, ids [2]uuid.UUID, command string) (*custodyTrust, error) {
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxCustodyPEM {
		return nil, errCustodyTrust
	}
	data, err := io.ReadAll(io.LimitReader(file, maxCustodyPEM+1))
	if err != nil || int64(len(data)) != info.Size() {
		return nil, errCustodyTrust
	}
	// pem.Decode alone skips arbitrary leading text and malformed blocks.
	bundle := bytes.TrimSpace(data)
	if !bytes.HasPrefix(bundle, []byte("-----BEGIN CERTIFICATE-----")) || bytes.Count(bundle, []byte("-----BEGIN ")) != 1 {
		return nil, errCustodyTrust
	}
	block, rest := pem.Decode(bundle)
	if block == nil || block.Type != "CERTIFICATE" || len(block.Headers) != 0 || len(rest) != 0 {
		return nil, errCustodyTrust
	}
	prefix := ids[0].String() + ":" + ids[1].String() + ":" + command + ":ok:"
	if len(prefix)+base64.StdEncoding.EncodedLen(len(block.Bytes)) > maxCustodyReceipt {
		return nil, errCustodyTrust
	}
	ca, err := x509.ParseCertificate(block.Bytes)
	if err != nil || !ca.BasicConstraintsValid || !ca.IsCA || ca.KeyUsage&x509.KeyUsageCertSign == 0 ||
		len(ca.UnhandledCriticalExtensions) != 0 || !bytes.Equal(ca.RawSubject, ca.RawIssuer) || ca.CheckSignatureFrom(ca) != nil {
		return nil, errCustodyTrust
	}
	trust := &custodyTrust{file: file, info: info, data: data, ca: ca}
	if !trust.current() {
		return nil, errCustodyTrust
	}
	trust.receipt = prefix + base64.StdEncoding.EncodeToString(ca.Raw)
	return trust, nil
}

func (t *custodyTrust) current() bool {
	now := time.Now()
	if now.Before(t.ca.NotBefore) || now.After(t.ca.NotAfter) {
		return false
	}
	data := make([]byte, len(t.data))
	if _, err := t.file.ReadAt(data, 0); err != nil || !bytes.Equal(data, t.data) {
		return false
	}
	info, err := os.Stat(t.file.Name())
	return err == nil && os.SameFile(t.info, info) && info.Size() == t.info.Size() && info.ModTime().Equal(t.info.ModTime())
}

func (t *custodyTrust) tlsConfig() *tls.Config {
	roots := x509.NewCertPool()
	roots.AddCert(t.ca)
	return &tls.Config{
		RootCAs:    roots,
		MinVersion: tls.VersionTLS12,
		// pq sets ServerName from each pinned Host via SSLSNI. Require the
		// verified chain to end at this CA even if pq finds a home root.crt.
		VerifyConnection: func(state tls.ConnectionState) error {
			for _, chain := range state.VerifiedChains {
				if chain[len(chain)-1].Equal(t.ca) {
					return nil
				}
			}
			return errCustodyTrust
		},
	}
}
