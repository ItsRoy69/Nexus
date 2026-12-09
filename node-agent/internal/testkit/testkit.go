// Package testkit builds what the node agent's tests need: fleet signing keys and signed jobs,
// a throwaway certificate authority with server and client certificates, and small helpers.
package testkit

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"net/url"
	"strings"
	"testing"
	"time"

	"nexus.local/contracts"
)

// Ptr returns a pointer to v.
func Ptr[T any](v T) *T { return &v }

// Signer signs jobs the way the fleet does.
type Signer struct {
	KeyID string
	Priv  ed25519.PrivateKey
	Pub   ed25519.PublicKey
}

// NewSigner makes a fresh Ed25519 key. t may be nil outside tests (the fake fleet command).
func NewSigner(t testing.TB, keyID string) Signer {
	t = orPanic(t)
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return Signer{KeyID: keyID, Priv: priv, Pub: pub}
}

// Keys is the key set a node gets at enrolment.
func (s Signer) Keys() map[string]ed25519.PublicKey {
	return map[string]ed25519.PublicKey{s.KeyID: s.Pub}
}

// PublicB64 is the key as the enrolment response carries it.
func (s Signer) PublicB64() string { return contracts.B64URL.EncodeToString(s.Pub) }

// Sign returns the SignedJob JSON for job.
func (s Signer) Sign(t testing.TB, job contracts.Job) []byte {
	t = orPanic(t)
	t.Helper()
	job.KeyID = s.KeyID
	sj, err := contracts.SignJob(job, s.Priv)
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(sj)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// SignObject signs an arbitrary job object, such as one with an extra field.
func (s Signer) SignObject(t testing.TB, job map[string]any) []byte {
	t.Helper()
	c, err := contracts.CanonicalizeValue(job)
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(map[string]any{"job": job, "sig": contracts.B64URL.EncodeToString(ed25519.Sign(s.Priv, c))})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// JobObject turns a job into a generic object, for tampering in tests.
func JobObject(t testing.TB, job contracts.Job) map[string]any {
	t.Helper()
	b, err := json.Marshal(job)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	if err := dec.Decode(&m); err != nil {
		t.Fatal(err)
	}
	return m
}

// PlanHash is a fixed, valid plan hash.
const PlanHash = "4f1c0b1f9d5e3a7c2b8e6d4a0c9f7e5d3b1a8c6e4f2d0b9a7c5e3f1d8b6a4c2e"

// SHA is a fixed, valid artifact digest.
const SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// Job is a valid job for nodeID, inside its window at now; tests change what they need.
func Job(nodeID string, kind contracts.StepKind, now time.Time) contracts.Job {
	j := contracts.Job{
		JobID: contracts.NewID("job", now), ExecutionID: contracts.NewID("exe", now), RunID: contracts.NewID("run", now),
		SiteID: "site-a", NodeID: nodeID, StepID: "s01", Attempt: 1, Kind: kind, Service: "checkout", Version: "2.3",
		PlanHash: PlanHash, IssuedAt: now.UTC().Format(time.RFC3339), NotBefore: now.Add(-time.Minute).UTC().Format(time.RFC3339),
		NotAfter: now.Add(10 * time.Minute).UTC().Format(time.RFC3339), TimeoutSec: 60,
	}
	art := &contracts.Artifact{Type: "tarball", Ref: "http://artifacts:8090/checkout-2.3.tgz", SHA256: SHA}
	rt := &contracts.RuntimeSpec{Type: contracts.RuntimeTypeNode, Manager: contracts.ProcessManagerSupervised}
	switch kind {
	case contracts.StepKindPull:
		j.Params.Artifact = art
	case contracts.StepKindStart:
		j.Params.Artifact, j.Params.Runtime, j.Params.Port = art, rt, Ptr[int64](8080)
	case contracts.StepKindRunSuite:
		j.Service, j.Version = "regression", "4.2"
		j.Params.Artifact = &contracts.Artifact{Type: "tarball", Ref: "http://artifacts:8090/regression-4.2.tgz", SHA256: SHA}
		j.Params.Runtime = &contracts.RuntimeSpec{Type: contracts.RuntimeTypeBinary, Manager: contracts.ProcessManagerSupervised}
		j.TimeoutSec = 900
	case contracts.StepKindHealthCheck:
		j.Params.Path, j.Params.ExpectStatus, j.Params.Probes = "/healthz", Ptr[int64](200), Ptr[int64](4)
		j.Params.IntervalSec, j.Params.ProbeTimeoutSec = Ptr[int64](5), Ptr[int64](2)
	case contracts.StepKindBake:
		j.Params.Path, j.Params.DurationSec, j.Params.IntervalSec = "/healthz", Ptr[int64](60), Ptr[int64](5)
	case contracts.StepKindSwitchTraffic:
		j.Params.ToVersion, j.Params.FromVersion, j.Params.Port = "2.3", "2.2", Ptr[int64](8080)
	case contracts.StepKindStop:
		j.Params.StopVersion = "2.2"
	}
	return j
}

// AllowAll is an allowlist that permits the test jobs.
func AllowAll() contracts.NodeAllowList {
	return contracts.NodeAllowList{
		Kinds: []contracts.StepKind{contracts.StepKindPull, contracts.StepKindStart, contracts.StepKindHealthCheck,
			contracts.StepKindSwitchTraffic, contracts.StepKindStop, contracts.StepKindRunSuite, contracts.StepKindBake},
		Services:        []string{"checkout", "payments", "regression"},
		ArtifactSources: []string{"http://artifacts:8090/"},
		Managers:        []string{"supervised", "systemd", "cron", "container"},
		Runtimes:        []string{"node", "python", "binary", "auto"},
		MaxTimeoutSec:   1800,
	}
}

// CA is a throwaway certificate authority.
type CA struct {
	Cert *x509.Certificate
	Key  *ecdsa.PrivateKey
	PEM  []byte
}

func nextSerial() *big.Int {
	n, err := rand.Int(rand.Reader, big.NewInt(1<<62))
	if err != nil {
		panic(err)
	}
	return n.Add(n, big.NewInt(1))
}

// NewCA makes a CA certificate valid for a day. t may be nil inside handlers.
func NewCA(t testing.TB) CA {
	t = orPanic(t)
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: nextSerial(), Subject: pkix.Name{CommonName: "NEXUS test fleet CA"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return CA{Cert: cert, Key: key, PEM: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})}
}

// ServerCert issues a server certificate for the names (DNS names or IPs). With chain, the CA
// is sent in the handshake after the leaf.
func (ca CA) ServerCert(t testing.TB, chain bool, names ...string) tls.Certificate {
	t = orPanic(t)
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: nextSerial(), Subject: pkix.Name{CommonName: names[0]},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	for _, n := range names {
		if ip := net.ParseIP(n); ip != nil {
			tmpl.IPAddresses = append(tmpl.IPAddresses, ip)
		} else {
			tmpl.DNSNames = append(tmpl.DNSNames, n)
		}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.Cert, &key.PublicKey, ca.Key)
	if err != nil {
		t.Fatal(err)
	}
	c := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
	if chain {
		c.Certificate = append(c.Certificate, ca.Cert.Raw)
	}
	return c
}

// ClientCertPEM issues a node client certificate the way the fleet does: CN = nodeID and the URI
// SAN spiffe://nexus/node/<nodeID>.
func (ca CA) ClientCertPEM(t testing.TB, pub *ecdsa.PublicKey, nodeID string, validFor time.Duration) []byte {
	t = orPanic(t)
	t.Helper()
	u, _ := url.Parse("spiffe://nexus/node/" + nodeID)
	tmpl := &x509.Certificate{
		SerialNumber: nextSerial(), Subject: pkix.Name{CommonName: nodeID}, URIs: []*url.URL{u},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(validFor),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.Cert, pub, ca.Key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

// panicTB stands in for a testing.TB where none is at hand (inside HTTP handlers).
type panicTB struct{ testing.TB }

func orPanic(t testing.TB) testing.TB {
	if t == nil {
		return panicTB{}
	}
	return t
}

func (panicTB) Helper()                   {}
func (panicTB) Fatal(args ...any)         { panic(fmt.Sprint(args...)) }
func (panicTB) Fatalf(f string, a ...any) { panic(fmt.Sprintf(f, a...)) }

// PEMCert wraps a DER certificate in PEM.
func PEMCert(der []byte) []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

// TarEntry is one entry of a test archive.
type TarEntry struct {
	Name     string
	Body     string
	Mode     int64
	Type     byte // tar.TypeReg by default
	Linkname string
}

// Tarball builds a gzipped tar from entries, including unsafe ones.
func Tarball(t testing.TB, entries ...TarEntry) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, e := range entries {
		typ := e.Type
		if typ == 0 {
			typ = tar.TypeReg
		}
		mode := e.Mode
		if mode == 0 {
			mode = 0o644
		}
		h := &tar.Header{Name: e.Name, Mode: mode, Typeflag: typ, Linkname: e.Linkname, ModTime: time.Unix(0, 0)}
		if typ == tar.TypeReg {
			h.Size = int64(len(e.Body))
		}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if typ == tar.TypeReg && e.Body != "" {
			if _, err := tw.Write([]byte(e.Body)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// HasLine reports whether any line contains sub.
func HasLine(lines []string, sub string) bool {
	for _, l := range lines {
		if strings.Contains(l, sub) {
			return true
		}
	}
	return false
}
