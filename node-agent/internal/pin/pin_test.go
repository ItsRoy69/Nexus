package pin_test

import (
	"crypto/tls"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nexus.local/node-agent/internal/pin"
	"nexus.local/node-agent/internal/testkit"
)

func TestParseFingerprint(t *testing.T) {
	hex := strings.Repeat("ab", 32)
	for in, ok := range map[string]bool{
		"sha256:" + hex: true, "  SHA256:" + strings.ToUpper(hex) + "\n": true,
		hex: false, "sha1:" + hex: false, "sha256:" + hex[:62]: false, "sha256:" + strings.Repeat("zz", 32): false, "": false,
	} {
		got, err := pin.ParseFingerprint(in)
		if (err == nil) != ok || (ok && got != "sha256:"+hex) {
			t.Errorf("%q: %q %v", in, got, err)
		}
	}
}

func TestLoadPinnedCA(t *testing.T) {
	ca, other := testkit.NewCA(t), testkit.NewCA(t)
	p := filepath.Join(t.TempDir(), "ca.crt")
	if err := os.WriteFile(p, ca.PEM, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := pin.LoadPinnedCA(p, pin.Fingerprint(ca.Cert)); err != nil {
		t.Fatal(err)
	}
	if _, err := pin.LoadPinnedCA(p, pin.Fingerprint(other.Cert)); err == nil {
		t.Fatal("a CA file that does not match the pin was used")
	}
}

func TestVerifyPinned(t *testing.T) {
	ca, rogue := testkit.NewCA(t), testkit.NewCA(t)
	fp := pin.Fingerprint(ca.Cert)
	chain := func(c tls.Certificate) tls.ConnectionState {
		var cs tls.ConnectionState
		for _, der := range c.Certificate {
			cert, err := pin.ParseCertPEM(testkit.PEMCert(der))
			if err != nil {
				t.Fatal(err)
			}
			cs.PeerCertificates = append(cs.PeerCertificates, cert)
		}
		return cs
	}
	good := chain(ca.ServerCert(t, true, "fleet"))
	if err := pin.VerifyPinned(good, "fleet", fp, nil); err != nil {
		t.Fatal(err)
	}
	if err := pin.VerifyPinned(good, "other-host", fp, nil); err == nil {
		t.Error("accepted a certificate for another name")
	}
	if err := pin.VerifyPinned(good, "fleet", pin.Fingerprint(rogue.Cert), nil); err == nil {
		t.Error("accepted a chain without the pinned CA")
	}
	// A rogue leaf presented beside the real CA certificate.
	forged := rogue.ServerCert(t, false, "fleet")
	forged.Certificate = append(forged.Certificate, ca.Cert.Raw)
	if err := pin.VerifyPinned(chain(forged), "fleet", fp, nil); err == nil {
		t.Error("accepted a leaf the pinned CA did not sign")
	}
	bare := chain(ca.ServerCert(t, false, "fleet"))
	if err := pin.VerifyPinned(bare, "fleet", fp, nil); err == nil {
		t.Error("accepted a chain without any CA")
	}
	if err := pin.VerifyPinned(bare, "fleet", fp, ca.Cert); err != nil {
		t.Errorf("local CA copy: %v", err)
	}
	if err := pin.VerifyPinned(bare, "fleet", fp, rogue.Cert); err == nil {
		t.Error("accepted a local CA that does not match the pin")
	}
	if err := pin.VerifyPinned(tls.ConnectionState{}, "fleet", fp, nil); err == nil {
		t.Error("accepted no certificate")
	}
}
