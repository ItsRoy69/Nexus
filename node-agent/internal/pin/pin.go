// Package pin pins the fleet's certificate authority by the SHA-256 of its SubjectPublicKeyInfo
// (C9: "the node pins the fleet CA by caFingerprint") and builds the agent's TLS configurations.
package pin

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
)

var fingerprintPattern = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)

// Fingerprint is "sha256:<hex of the certificate's SubjectPublicKeyInfo DER>".
func Fingerprint(cert *x509.Certificate) string {
	sum := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// ParseFingerprint normalises and validates a pin.
func ParseFingerprint(s string) (string, error) {
	fp := strings.ToLower(strings.TrimSpace(s))
	if !fingerprintPattern.MatchString(fp) {
		return "", errors.New(`CA fingerprint must look like "sha256:<64 hex digits>"`)
	}
	return fp, nil
}

// ReadFingerprintFile reads a pin written by the fleet (FLEET_DATA_DIR/public/ca-fingerprint).
func ReadFingerprintFile(path string) (string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read CA fingerprint: %w", err)
	}
	return ParseFingerprint(string(b))
}

// ParseCertPEM decodes the first CERTIFICATE block.
func ParseCertPEM(b []byte) (*x509.Certificate, error) {
	for {
		var block *pem.Block
		block, b = pem.Decode(b)
		if block == nil {
			return nil, errors.New("no certificate in PEM data")
		}
		if block.Type == "CERTIFICATE" {
			return x509.ParseCertificate(block.Bytes)
		}
	}
}

// LoadPinnedCA reads a CA certificate from a trusted local file and checks it against the pin.
func LoadPinnedCA(path, pin string) (*x509.Certificate, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read CA certificate: %w", err)
	}
	ca, err := ParseCertPEM(b)
	if err != nil {
		return nil, fmt.Errorf("CA certificate %s: %w", path, err)
	}
	if got := Fingerprint(ca); got != pin {
		return nil, fmt.Errorf("CA certificate %s does not match the pinned fingerprint", path)
	}
	return ca, nil
}

// EnrolConfig is the TLS configuration for POST /enrol, before the node has a client
// certificate. The fleet's chain must verify against a CA whose SPKI fingerprint is pin: either
// localCA (read from a trusted local file and already checked against the pin) or a certificate
// the server presents in its chain. Nothing, including the one-time token, is sent otherwise.
func EnrolConfig(serverName, pin string, localCA *x509.Certificate) *tls.Config {
	return &tls.Config{
		MinVersion: tls.VersionTLS13,
		ServerName: serverName,
		// The default verification is replaced, not dropped: VerifyConnection below runs on every
		// handshake and verifies the full chain against the pinned CA.
		InsecureSkipVerify: true, //nolint:gosec // pinned verification in VerifyConnection
		VerifyConnection: func(cs tls.ConnectionState) error {
			return VerifyPinned(cs, serverName, pin, localCA)
		},
	}
}

// VerifyPinned checks the presented chain against the pinned CA and the server name.
func VerifyPinned(cs tls.ConnectionState, serverName, pin string, localCA *x509.Certificate) error {
	if len(cs.PeerCertificates) == 0 {
		return errors.New("fleet presented no certificate")
	}
	leaf := cs.PeerCertificates[0]
	ca := localCA
	if ca == nil {
		for _, c := range cs.PeerCertificates[1:] {
			if c.IsCA && Fingerprint(c) == pin {
				ca = c
				break
			}
		}
	}
	if ca == nil {
		return errors.New("fleet certificate chain does not include the pinned CA")
	}
	if Fingerprint(ca) != pin {
		return errors.New("fleet CA does not match the pinned fingerprint")
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	inter := x509.NewCertPool()
	for _, c := range cs.PeerCertificates[1:] {
		if c != ca {
			inter.AddCert(c)
		}
	}
	_, err := leaf.Verify(x509.VerifyOptions{
		DNSName:       serverName,
		Roots:         roots,
		Intermediates: inter,
		KeyUsages:     []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	})
	if err != nil {
		return fmt.Errorf("fleet certificate does not verify against the pinned CA: %w", err)
	}
	return nil
}

// Both configurations require TLS 1.3, which is all the fleet's node API serves.

// MutualConfig is the mTLS configuration for every call after enrolment: the client certificate
// identifies the node, and only the enrolment CA (still matching the pin) is trusted.
func MutualConfig(serverName, pin string, ca *x509.Certificate, client tls.Certificate) *tls.Config {
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	return &tls.Config{
		MinVersion:   tls.VersionTLS13,
		ServerName:   serverName,
		RootCAs:      roots,
		Certificates: []tls.Certificate{client},
		VerifyConnection: func(cs tls.ConnectionState) error {
			if Fingerprint(ca) != pin {
				return errors.New("stored CA no longer matches the pinned fingerprint")
			}
			return nil
		},
	}
}
