package pki

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

var now = time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)

func mustCA(t *testing.T) *CA {
	t.Helper()
	ca, _, err := Generate(now)
	if err != nil {
		t.Fatal(err)
	}
	return ca
}

func nodeKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func pubPEM(t *testing.T, pub any) string {
	t.Helper()
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
}

func parsePEM(t *testing.T, b []byte) *x509.Certificate {
	t.Helper()
	blk, _ := pem.Decode(b)
	if blk == nil {
		t.Fatal("no PEM")
	}
	c, err := x509.ParseCertificate(blk.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestCAAndFingerprint(t *testing.T) {
	ca := mustCA(t)
	if !ca.Cert.IsCA || !ca.Cert.MaxPathLenZero {
		t.Error("CA flags")
	}
	fp := ca.Fingerprint()
	if !regexp.MustCompile(`^sha256:[a-f0-9]{64}$`).MatchString(fp) {
		t.Fatalf("fingerprint %q", fp)
	}
	sum := sha256.Sum256(ca.Cert.RawSubjectPublicKeyInfo)
	if fp != "sha256:"+hex.EncodeToString(sum[:]) {
		t.Error("fingerprint is not the SHA-256 of the SPKI DER")
	}
}

func TestIssueClientCert(t *testing.T) {
	ca := mustCA(t)
	key := nodeKey(t)
	pub, err := ParseNodePublicKey(pubPEM(t, &key.PublicKey))
	if err != nil {
		t.Fatal(err)
	}
	iss, err := ca.IssueClientCert(pub, "nod_01KEQ000000000000000000E1A", now)
	if err != nil {
		t.Fatal(err)
	}
	cert := parsePEM(t, iss.CertPEM)
	if cert.Subject.CommonName != "nod_01KEQ000000000000000000E1A" || len(cert.URIs) != 1 ||
		cert.URIs[0].String() != "spiffe://nexus/node/nod_01KEQ000000000000000000E1A" {
		t.Errorf("identity: CN %q URIs %v", cert.Subject.CommonName, cert.URIs)
	}
	if cert.NotAfter.Sub(now) != ClientCertValidity || len(cert.ExtKeyUsage) != 1 || cert.ExtKeyUsage[0] != x509.ExtKeyUsageClientAuth {
		t.Errorf("validity %v usage %v", cert.NotAfter.Sub(now), cert.ExtKeyUsage)
	}
	pool := x509.NewCertPool()
	pool.AddCert(ca.Cert)
	if _, err := cert.Verify(x509.VerifyOptions{Roots: pool, CurrentTime: now, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}); err != nil {
		t.Errorf("verify: %v", err)
	}
	id, serial, err := NodeIdentity(cert)
	if err != nil || id != "nod_01KEQ000000000000000000E1A" || serial != iss.Serial {
		t.Errorf("NodeIdentity = %q %q %v (issued serial %q)", id, serial, err, iss.Serial)
	}
}

func TestNodeIdentityRefusesMismatchedSAN(t *testing.T) {
	ca := mustCA(t)
	key := nodeKey(t)
	u, _ := url.Parse(SpiffeID("nod_other"))
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(7), Subject: pkix.Name{CommonName: "nod_mine"}, NotBefore: now, NotAfter: now.Add(time.Hour),
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}, URIs: []*url.URL{u}}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.Cert, &key.PublicKey, ca.Key)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	if _, _, err := NodeIdentity(cert); err == nil {
		t.Error("a URI SAN that does not match the CN must be refused")
	}
}

func TestParseNodePublicKey(t *testing.T) {
	p384, _ := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	edPub, _, _ := ed25519.GenerateKey(rand.Reader)
	good := pubPEM(t, &nodeKey(t).PublicKey)
	cases := map[string]string{
		"P-384":         pubPEM(t, &p384.PublicKey),
		"Ed25519":       pubPEM(t, edPub),
		"garbage":       "not a key",
		"trailing data": good + "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n",
		"private key":   strings.Replace(good, "PUBLIC KEY", "PRIVATE KEY", 2),
	}
	for name, in := range cases {
		if _, err := ParseNodePublicKey(in); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if _, err := ParseNodePublicKey(good); err != nil {
		t.Errorf("P-256: %v", err)
	}
}

func TestLoadOrCreate(t *testing.T) {
	dir := t.TempDir()
	if _, _, err := LoadOrCreate(Options{DataDir: dir, Now: now}); err == nil {
		t.Fatal("without AllowGenerate a missing CA must stop the fleet")
	}
	ca1, generated, err := LoadOrCreate(Options{DataDir: dir, AllowGenerate: true, Now: now})
	if err != nil || !generated {
		t.Fatalf("generate: %v %v", generated, err)
	}
	info, err := os.Stat(filepath.Join(dir, "ca.key"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("ca.key mode %v %v", info.Mode().Perm(), err)
	}
	ca2, generated, err := LoadOrCreate(Options{DataDir: dir, AllowGenerate: true, Now: now})
	if err != nil || generated || ca2.Fingerprint() != ca1.Fingerprint() {
		t.Fatalf("reload: %v %v", generated, err)
	}
	ca3, _, err := LoadOrCreate(Options{CertFile: filepath.Join(dir, "ca.crt"), KeyFile: filepath.Join(dir, "ca.key"), Now: now})
	if err != nil || ca3.Fingerprint() != ca1.Fingerprint() {
		t.Fatalf("explicit files: %v", err)
	}
	other := t.TempDir()
	if _, _, err := LoadOrCreate(Options{DataDir: other, AllowGenerate: true, Now: now}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := LoadOrCreate(Options{CertFile: filepath.Join(dir, "ca.crt"), KeyFile: filepath.Join(other, "ca.key")}); err == nil {
		t.Error("a key that does not match the certificate must be refused")
	}
	pub := filepath.Join(dir, "public")
	if err := ca1.Publish(pub); err != nil {
		t.Fatal(err)
	}
	fp, _ := os.ReadFile(filepath.Join(pub, "ca-fingerprint"))
	crt, _ := os.ReadFile(filepath.Join(pub, "ca.crt"))
	if string(fp) != ca1.Fingerprint()+"\n" || string(crt) != string(ca1.CertPEM) {
		t.Errorf("published %q", fp)
	}
	if _, err := os.Stat(filepath.Join(pub, "ca.key")); err == nil {
		t.Error("the CA key must never be published")
	}
}

func TestServerCertsRenew(t *testing.T) {
	ca := mustCA(t)
	clock := now
	certs, err := ca.NewServerCerts([]string{"fleet", "localhost", "127.0.0.1"}, func() time.Time { return clock })
	if err != nil {
		t.Fatal(err)
	}
	first, _ := certs.Get(nil)
	if len(first.Certificate) != 2 || first.Leaf.Subject.CommonName == "" {
		t.Fatal("the chain must carry the CA so nodes can pin it")
	}
	pool := x509.NewCertPool()
	pool.AddCert(ca.Cert)
	for _, name := range []string{"fleet", "localhost"} {
		if _, err := first.Leaf.Verify(x509.VerifyOptions{DNSName: name, Roots: pool, CurrentTime: now}); err != nil {
			t.Errorf("server certificate for %s: %v", name, err)
		}
	}
	clock = now.Add(30 * 24 * time.Hour)
	same, _ := certs.Get(nil)
	clock = now.Add(61 * 24 * time.Hour)
	renewed, _ := certs.Get(nil)
	if same != first || renewed == first || !renewed.Leaf.NotAfter.After(first.Leaf.NotAfter) {
		t.Error("the server certificate must be renewed 30 days before it expires, and not before")
	}
}

// TestMutualTLS is the C9 handshake: certificates from the fleet CA are verified; a
// certificate from another CA, or an expired one, fails the handshake; no certificate is
// allowed at the TLS layer (enrolment) and refused per route.
func TestMutualTLS(t *testing.T) {
	ca := mustCA(t)
	certs, err := ca.NewServerCerts([]string{"localhost"}, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", ca.ServerTLSConfig(certs))
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(r.TLS.VerifiedChains) == 0 {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		id, _, err := NodeIdentity(r.TLS.PeerCertificates[0])
		if err != nil {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(w, id)
	}), ReadHeaderTimeout: 5 * time.Second, ErrorLog: nil}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	target := "https://localhost:" + port + "/"

	roots := x509.NewCertPool()
	roots.AddCert(ca.Cert)
	client := func(certs ...tls.Certificate) *http.Client {
		return &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{
			RootCAs: roots, Certificates: certs, MinVersion: tls.VersionTLS13,
		}}}
	}
	issue := func(signer *CA, at time.Time) tls.Certificate {
		key := nodeKey(t)
		iss, err := signer.IssueClientCert(&key.PublicKey, "nod_test", at)
		if err != nil {
			t.Fatal(err)
		}
		keyDER, _ := x509.MarshalECPrivateKey(key)
		pair, err := tls.X509KeyPair(iss.CertPEM, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}))
		if err != nil {
			t.Fatal(err)
		}
		return pair
	}

	resp, err := client(issue(ca, time.Now())).Get(target)
	if err != nil {
		t.Fatalf("valid node certificate: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "nod_test" {
		t.Fatalf("valid node certificate: %d %q", resp.StatusCode, body)
	}

	resp, err = client().Get(target)
	if err != nil {
		t.Fatalf("no certificate: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("no certificate: status %d", resp.StatusCode)
	}

	stranger := mustCA(t)
	if resp, err := client(issue(stranger, time.Now())).Get(target); err == nil {
		resp.Body.Close()
		t.Error("a certificate from another CA must fail the handshake")
	}
	if resp, err := client(issue(ca, time.Now().Add(-40*24*time.Hour))).Get(target); err == nil {
		resp.Body.Close()
		t.Error("an expired certificate must fail the handshake")
	}
}
