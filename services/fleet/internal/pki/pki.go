// Package pki is the fleet's node certificate authority (C9). Nodes generate their own ECDSA
// P-256 keys and get 30-day client certificates whose CN is the nodeId, with the URI SAN
// spiffe://nexus/node/<nodeId>. Nodes pin the CA by the SHA-256 of its SubjectPublicKeyInfo.
package pki

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// ClientCertValidity is how long a node certificate lasts.
const ClientCertValidity = 30 * 24 * time.Hour

// CA signs node and server certificates.
type CA struct {
	Cert    *x509.Certificate
	Key     *ecdsa.PrivateKey
	CertPEM []byte
}

// Fingerprint is "sha256:<hex>" of the certificate's SubjectPublicKeyInfo DER.
func Fingerprint(cert *x509.Certificate) string {
	sum := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// Fingerprint of this CA.
func (ca *CA) Fingerprint() string { return Fingerprint(ca.Cert) }

func serial() (*big.Int, error) {
	n, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return nil, fmt.Errorf("serial: %w", err)
	}
	return n.Add(n, big.NewInt(1)), nil
}

// SerialHex is how serials are stored and compared.
func SerialHex(n *big.Int) string { return n.Text(16) }

// Generate makes a new self-signed P-256 CA valid for ten years.
func Generate(now time.Time) (*CA, []byte, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, fmt.Errorf("generate CA key: %w", err)
	}
	sn, err := serial()
	if err != nil {
		return nil, nil, err
	}
	tmpl := &x509.Certificate{
		SerialNumber:          sn,
		Subject:               pkix.Name{CommonName: "NEXUS fleet node CA", Organization: []string{"NEXUS"}},
		NotBefore:             now.Add(-5 * time.Minute),
		NotAfter:              now.Add(10 * 365 * 24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		MaxPathLenZero:        true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign | x509.KeyUsageDigitalSignature,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, nil, fmt.Errorf("create CA certificate: %w", err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, nil, fmt.Errorf("marshal CA key: %w", err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
	ca, err := Load(certPEM, keyPEM)
	return ca, keyPEM, err
}

// Load parses a CA certificate and its PKCS#8 (or SEC 1) ECDSA key, and checks they match.
func Load(certPEM, keyPEM []byte) (*CA, error) {
	cb, _ := pem.Decode(certPEM)
	if cb == nil || cb.Type != "CERTIFICATE" {
		return nil, errors.New("CA certificate: no CERTIFICATE PEM block")
	}
	cert, err := x509.ParseCertificate(cb.Bytes)
	if err != nil {
		return nil, fmt.Errorf("CA certificate: %w", err)
	}
	if !cert.IsCA {
		return nil, errors.New("CA certificate is not a CA")
	}
	kb, _ := pem.Decode(keyPEM)
	if kb == nil {
		return nil, errors.New("CA key: no PEM block")
	}
	var key *ecdsa.PrivateKey
	switch kb.Type {
	case "PRIVATE KEY":
		k, err := x509.ParsePKCS8PrivateKey(kb.Bytes)
		if err != nil {
			return nil, fmt.Errorf("CA key: %w", err)
		}
		ek, ok := k.(*ecdsa.PrivateKey)
		if !ok {
			return nil, errors.New("CA key must be ECDSA")
		}
		key = ek
	case "EC PRIVATE KEY":
		k, err := x509.ParseECPrivateKey(kb.Bytes)
		if err != nil {
			return nil, fmt.Errorf("CA key: %w", err)
		}
		key = k
	default:
		return nil, fmt.Errorf("CA key: unsupported PEM block %q", kb.Type)
	}
	pub, ok := cert.PublicKey.(*ecdsa.PublicKey)
	if !ok || !pub.Equal(&key.PublicKey) {
		return nil, errors.New("CA key does not match the CA certificate")
	}
	return &CA{Cert: cert, Key: key, CertPEM: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})}, nil
}

// Options says where the CA lives.
type Options struct {
	CertFile, KeyFile string // both set: load them
	DataDir           string // development: ca.crt and ca.key here, generated when missing
	AllowGenerate     bool
	Now               time.Time
}

// LoadOrCreate loads the configured CA, or in development loads or creates one under DataDir
// (key mode 0600). It reports whether a new CA was generated.
func LoadOrCreate(o Options) (*CA, bool, error) {
	if o.CertFile != "" {
		ca, err := loadFiles(o.CertFile, o.KeyFile)
		return ca, false, err
	}
	if !o.AllowGenerate {
		return nil, false, errors.New("no CA configured: set FLEET_CA_CERT_FILE and FLEET_CA_KEY_FILE")
	}
	certFile, keyFile := filepath.Join(o.DataDir, "ca.crt"), filepath.Join(o.DataDir, "ca.key")
	if _, err := os.Stat(certFile); err == nil {
		ca, err := loadFiles(certFile, keyFile)
		return ca, false, err
	}
	ca, keyPEM, err := Generate(o.Now)
	if err != nil {
		return nil, false, err
	}
	if err := os.MkdirAll(o.DataDir, 0o700); err != nil {
		return nil, false, fmt.Errorf("create %s: %w", o.DataDir, err)
	}
	if err := writeFileAtomic(keyFile, keyPEM, 0o600); err != nil {
		return nil, false, err
	}
	if err := writeFileAtomic(certFile, ca.CertPEM, 0o644); err != nil {
		return nil, false, err
	}
	return ca, true, nil
}

func loadFiles(certFile, keyFile string) (*CA, error) {
	certPEM, err := os.ReadFile(certFile)
	if err != nil {
		return nil, fmt.Errorf("read CA certificate: %w", err)
	}
	keyPEM, err := os.ReadFile(keyFile)
	if err != nil {
		return nil, fmt.Errorf("read CA key: %w", err)
	}
	return Load(certPEM, keyPEM)
}

// writeFileAtomic writes a new file with mode from the first byte (O_EXCL, so a stale temp
// file with wider permissions is never reused), then renames it into place.
func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	tmp := path + ".tmp"
	if err := os.Remove(tmp); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove stale %s: %w", tmp, err)
	}
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return fmt.Errorf("create %s: %w", tmp, err)
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return fmt.Errorf("write %s: %w", tmp, err)
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return fmt.Errorf("sync %s: %w", tmp, err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("close %s: %w", tmp, err)
	}
	if err := os.Rename(tmp, path); err != nil {
		return fmt.Errorf("rename %s: %w", path, err)
	}
	return nil
}

// Publish writes the CA fingerprint and certificate (public data only) to dir, for nodes on
// the same host to pin (docs/build-interfaces.md).
func (ca *CA) Publish(dir string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("create %s: %w", dir, err)
	}
	if err := writeFileAtomic(filepath.Join(dir, "ca-fingerprint"), []byte(ca.Fingerprint()+"\n"), 0o644); err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(dir, "ca.crt"), ca.CertPEM, 0o644)
}

// SpiffeID is the URI SAN of a node certificate.
func SpiffeID(nodeID string) string { return "spiffe://nexus/node/" + nodeID }

// Issued is a new node certificate.
type Issued struct {
	CertPEM  []byte
	Serial   string
	NotAfter time.Time
}

// IssueClientCert signs a node's public key: CN = nodeId, URI SAN spiffe://nexus/node/<nodeId>,
// client authentication only.
func (ca *CA) IssueClientCert(pub *ecdsa.PublicKey, nodeID string, now time.Time) (Issued, error) {
	sn, err := serial()
	if err != nil {
		return Issued{}, err
	}
	u, err := url.Parse(SpiffeID(nodeID))
	if err != nil {
		return Issued{}, fmt.Errorf("node URI: %w", err)
	}
	notAfter := now.Add(ClientCertValidity)
	tmpl := &x509.Certificate{
		SerialNumber: sn,
		Subject:      pkix.Name{CommonName: nodeID, Organization: []string{"NEXUS nodes"}},
		NotBefore:    now.Add(-5 * time.Minute),
		NotAfter:     notAfter,
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
		URIs:         []*url.URL{u},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.Cert, pub, ca.Key)
	if err != nil {
		return Issued{}, fmt.Errorf("issue node certificate: %w", err)
	}
	return Issued{
		CertPEM:  pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		Serial:   SerialHex(sn),
		NotAfter: notAfter.UTC().Truncate(time.Second),
	}, nil
}

// ServerCertificate makes a fresh TLS server certificate for the node API, valid for 90 days.
// The chain includes the CA so a node can find and pin it before it has the CA certificate.
func (ca *CA) ServerCertificate(hosts []string, now time.Time) (tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("server key: %w", err)
	}
	sn, err := serial()
	if err != nil {
		return tls.Certificate{}, err
	}
	tmpl := &x509.Certificate{
		SerialNumber: sn,
		Subject:      pkix.Name{CommonName: "nexus-fleet node API"},
		NotBefore:    now.Add(-5 * time.Minute),
		NotAfter:     now.Add(90 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	seen := map[string]bool{}
	for _, h := range hosts {
		if h == "" || seen[h] {
			continue
		}
		seen[h] = true
		if ip := net.ParseIP(h); ip != nil {
			tmpl.IPAddresses = append(tmpl.IPAddresses, ip)
		} else {
			tmpl.DNSNames = append(tmpl.DNSNames, h)
		}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.Cert, &key.PublicKey, ca.Key)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("server certificate: %w", err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("parse server certificate: %w", err)
	}
	return tls.Certificate{Certificate: [][]byte{der, ca.Cert.Raw}, PrivateKey: key, Leaf: leaf}, nil
}

// TLSConfig is the node API's TLS: TLS 1.3, client certificates verified against the CA when
// presented. Enrolment works without one; every other route requires one (checked per route).
func (ca *CA) TLSConfig(server tls.Certificate) *tls.Config {
	pool := x509.NewCertPool()
	pool.AddCert(ca.Cert)
	return &tls.Config{
		MinVersion:   tls.VersionTLS13,
		Certificates: []tls.Certificate{server},
		ClientAuth:   tls.VerifyClientCertIfGiven,
		ClientCAs:    pool,
	}
}

// renewBefore is how long before expiry the node API's server certificate is replaced.
const renewBefore = 30 * 24 * time.Hour

// ServerCerts hands out the node API's server certificate and replaces it 30 days before it
// expires, so a long-running fleet never serves an expired certificate.
type ServerCerts struct {
	ca    *CA
	hosts []string
	now   func() time.Time
	mu    sync.Mutex
	cert  *tls.Certificate
}

// NewServerCerts issues the first server certificate for hosts.
func (ca *CA) NewServerCerts(hosts []string, now func() time.Time) (*ServerCerts, error) {
	s := &ServerCerts{ca: ca, hosts: hosts, now: now}
	if _, err := s.Get(nil); err != nil {
		return nil, err
	}
	return s, nil
}

// Get is a tls.Config GetCertificate callback.
func (s *ServerCerts) Get(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if s.cert == nil || s.cert.Leaf.NotAfter.Sub(now) < renewBefore {
		c, err := s.ca.ServerCertificate(s.hosts, now)
		if err != nil {
			if s.cert != nil && now.Before(s.cert.Leaf.NotAfter) {
				return s.cert, nil
			}
			return nil, err
		}
		s.cert = &c
	}
	return s.cert, nil
}

// ServerTLSConfig is TLSConfig with a renewing server certificate.
func (ca *CA) ServerTLSConfig(certs *ServerCerts) *tls.Config {
	cfg := ca.TLSConfig(tls.Certificate{})
	cfg.Certificates = nil
	cfg.GetCertificate = certs.Get
	return cfg
}

// ParseNodePublicKey accepts only a PEM SPKI ECDSA P-256 public key.
func ParseNodePublicKey(pemText string) (*ecdsa.PublicKey, error) {
	b, rest := pem.Decode([]byte(pemText))
	if b == nil || b.Type != "PUBLIC KEY" || len(bytes.TrimSpace(rest)) != 0 {
		return nil, errors.New("publicKeyPem must be one PEM PUBLIC KEY block")
	}
	k, err := x509.ParsePKIXPublicKey(b.Bytes)
	if err != nil {
		return nil, fmt.Errorf("publicKeyPem: %w", err)
	}
	ek, ok := k.(*ecdsa.PublicKey)
	if !ok || ek.Curve != elliptic.P256() {
		return nil, errors.New("publicKeyPem must be an ECDSA P-256 key")
	}
	return ek, nil
}

// NodeIdentity reads the nodeId and serial from a verified client certificate, and checks the
// URI SAN matches the CN.
func NodeIdentity(cert *x509.Certificate) (nodeID, serialHex string, err error) {
	nodeID = cert.Subject.CommonName
	if nodeID == "" {
		return "", "", errors.New("client certificate has no CN")
	}
	ok := false
	for _, u := range cert.URIs {
		if u.String() == SpiffeID(nodeID) {
			ok = true
		}
	}
	if !ok {
		return "", "", errors.New("client certificate URI SAN does not match its CN")
	}
	return nodeID, SerialHex(cert.SerialNumber), nil
}
