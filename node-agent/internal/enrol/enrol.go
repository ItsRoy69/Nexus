// Package enrol registers the node with the fleet (C9 POST /node/v1/enrol) and loads the identity
// it gets back. The node generates its own ECDSA P-256 key (mode 0600, never sent), pins the
// fleet's CA by fingerprint before sending the one-time token, and checks everything it receives.
package enrol

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/fleet"
	"nexus.local/node-agent/internal/pin"
	"nexus.local/node-agent/internal/state"
)

var nodeIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// Options configure one enrolment.
type Options struct {
	FleetURL     string
	Token        string
	Name         string
	Pin          string
	LocalCA      *x509.Certificate // optional trusted copy of the CA, already checked against Pin
	Capabilities contracts.NodeCapabilities
	AgentVersion string
	Paths        state.Paths
	Now          func() time.Time
	// NewKey enrols with a fresh key instead of the stored one (re-enrolment after a revocation);
	// the new key replaces the old one only once the fleet has issued its certificate.
	NewKey bool
}

// Record is what the node keeps after enrolment. Nothing in it is secret.
type Record struct {
	NodeID           string                 `json:"nodeId"`
	SiteID           *string                `json:"siteId"`
	Name             string                 `json:"name"`
	Region           string                 `json:"region"`
	GridZone         string                 `json:"gridZone"`
	Environments     []string               `json:"environments"`
	FleetSigningKeys []contracts.SigningKey `json:"fleetSigningKeys"`
	NodeAPIURL       string                 `json:"nodeApiUrl"`
	CAFingerprint    string                 `json:"caFingerprint"`
	EnrolledAt       string                 `json:"enrolledAt"`
}

// Identity is a loaded enrolment.
type Identity struct {
	Record Record
	Client tls.Certificate
	CA     *x509.Certificate
	Leaf   *x509.Certificate
}

// SigningKeys decodes the fleet's Ed25519 job-signing keys by key ID.
func (id Identity) SigningKeys() (map[string]ed25519.PublicKey, error) {
	return decodeKeys(id.Record.FleetSigningKeys)
}

// TLSConfig is the mTLS configuration for the node API.
func (id Identity) TLSConfig() (*tls.Config, error) {
	u, err := url.Parse(id.Record.NodeAPIURL)
	if err != nil || u.Hostname() == "" {
		return nil, errors.New("enrolment has no usable node API URL")
	}
	return pin.MutualConfig(u.Hostname(), id.Record.CAFingerprint, id.CA, id.Client), nil
}

// Enrolled reports whether the state directory holds an enrolment.
func Enrolled(p state.Paths) bool {
	for _, f := range []string{p.Key(), p.Cert(), p.CA(), p.Enrolment()} {
		if _, err := os.Stat(f); err != nil {
			return false
		}
	}
	return true
}

// LoadOrCreateKey returns the node's private key, creating it with mode 0600 the first time.
// A key file that others can read is refused: it may have leaked.
func LoadOrCreateKey(path string) (*ecdsa.PrivateKey, error) {
	b, err := os.ReadFile(path)
	if err == nil {
		if err := state.CheckPrivateFile(path); err != nil {
			return nil, fmt.Errorf("node key: %w", err)
		}
		block, _ := pem.Decode(b)
		if block == nil || block.Type != "PRIVATE KEY" {
			return nil, errors.New("node key is not a PKCS#8 PEM private key")
		}
		k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			return nil, fmt.Errorf("node key: %w", err)
		}
		ek, ok := k.(*ecdsa.PrivateKey)
		if !ok || ek.Curve != elliptic.P256() {
			return nil, errors.New("node key must be ECDSA P-256")
		}
		return ek, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("read node key: %w", err)
	}
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate node key: %w", err)
	}
	if err := writeKey(path, k); err != nil {
		return nil, err
	}
	return k, nil
}

func writeKey(path string, k *ecdsa.PrivateKey) error {
	der, err := x509.MarshalPKCS8PrivateKey(k)
	if err != nil {
		return fmt.Errorf("encode node key: %w", err)
	}
	return state.WriteFileAtomic(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600)
}

// Enrol registers the node and stores its identity. A 4xx answer (spent or unknown token) is a
// *fleet.StatusError that IsPermanent reports; network errors and 5xx answers can be retried.
func Enrol(ctx context.Context, o Options) (Identity, error) {
	if err := o.Paths.Ensure(); err != nil {
		return Identity{}, err
	}
	u, err := url.Parse(o.FleetURL)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" {
		return Identity{}, errors.New("fleet URL must be https://host[:port]")
	}
	if len(o.Token) < 16 {
		return Identity{}, errors.New("enrolment token is missing or too short")
	}
	var key *ecdsa.PrivateKey
	if o.NewKey {
		key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			return Identity{}, fmt.Errorf("generate node key: %w", err)
		}
	} else if key, err = LoadOrCreateKey(o.Paths.Key()); err != nil {
		return Identity{}, err
	}
	spki, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		return Identity{}, fmt.Errorf("encode public key: %w", err)
	}
	body, err := json.Marshal(contracts.EnrolRequest{
		Token:        o.Token,
		Name:         o.Name,
		PublicKeyPEM: string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: spki})),
		Capabilities: o.Capabilities,
		AgentVersion: o.AgentVersion,
	})
	if err != nil {
		return Identity{}, fmt.Errorf("encode enrolment: %w", err)
	}
	hc := &http.Client{
		Transport: &http.Transport{
			Proxy:               http.ProxyFromEnvironment,
			TLSClientConfig:     pin.EnrolConfig(u.Hostname(), o.Pin, o.LocalCA),
			TLSHandshakeTimeout: 10 * time.Second,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Timeout:       30 * time.Second,
	}
	defer hc.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.Scheme+"://"+u.Host+"/node/v1/enrol", bytes.NewReader(body))
	if err != nil {
		return Identity{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := hc.Do(req)
	if err != nil {
		return Identity{}, fmt.Errorf("enrol: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		se := &fleet.StatusError{Status: resp.StatusCode}
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		var eb contracts.ErrorBody
		if json.Unmarshal(b, &eb) == nil {
			se.Code, se.Message = string(eb.Error.Code), eb.Error.Message
		}
		return Identity{}, fmt.Errorf("enrol: %w", se)
	}
	var er contracts.EnrolResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&er); err != nil {
		return Identity{}, fmt.Errorf("enrol: decode answer: %w", err)
	}
	return store(o, key, er)
}

func store(o Options, key *ecdsa.PrivateKey, er contracts.EnrolResponse) (Identity, error) {
	now := time.Now
	if o.Now != nil {
		now = o.Now
	}
	if !nodeIDPattern.MatchString(er.NodeID) {
		return Identity{}, errors.New("enrol: fleet returned no usable nodeId")
	}
	ca, err := pin.ParseCertPEM([]byte(er.CaCertPEM))
	if err != nil {
		return Identity{}, fmt.Errorf("enrol: CA certificate: %w", err)
	}
	if !ca.IsCA || pin.Fingerprint(ca) != o.Pin {
		return Identity{}, errors.New("enrol: the returned CA does not match the pinned fingerprint")
	}
	leaf, err := pin.ParseCertPEM([]byte(er.ClientCertPEM))
	if err != nil {
		return Identity{}, fmt.Errorf("enrol: client certificate: %w", err)
	}
	if pub, ok := leaf.PublicKey.(*ecdsa.PublicKey); !ok || !pub.Equal(&key.PublicKey) {
		return Identity{}, errors.New("enrol: the client certificate is not for this node's key")
	}
	if leaf.Subject.CommonName != er.NodeID {
		return Identity{}, errors.New("enrol: the client certificate's common name is not the nodeId")
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, CurrentTime: now(), KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}); err != nil {
		return Identity{}, fmt.Errorf("enrol: client certificate does not verify against the CA: %w", err)
	}
	if _, err := decodeKeys(er.FleetSigningKeys); err != nil {
		return Identity{}, fmt.Errorf("enrol: %w", err)
	}
	apiURL := er.NodeAPIURL
	if apiURL == "" {
		apiURL = o.FleetURL
	}
	if u, err := url.Parse(apiURL); err != nil || u.Scheme != "https" || u.Hostname() == "" {
		return Identity{}, errors.New("enrol: node API URL must be https")
	}
	rec := Record{
		NodeID: er.NodeID, SiteID: er.SiteID, Name: o.Name, Region: er.Region, GridZone: er.GridZone,
		Environments: er.Environments, FleetSigningKeys: er.FleetSigningKeys, NodeAPIURL: apiURL,
		CAFingerprint: o.Pin, EnrolledAt: now().UTC().Format(time.RFC3339),
	}
	recJSON, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return Identity{}, fmt.Errorf("enrol: encode record: %w", err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leaf.Raw})
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: ca.Raw})
	if o.NewKey {
		if err := writeKey(o.Paths.Key(), key); err != nil {
			return Identity{}, err
		}
	}
	for _, w := range []struct {
		path string
		data []byte
		perm os.FileMode
	}{{o.Paths.CA(), caPEM, 0o644}, {o.Paths.Cert(), certPEM, 0o644}, {o.Paths.Enrolment(), recJSON, 0o600}} {
		if err := state.WriteFileAtomic(w.path, w.data, w.perm); err != nil {
			return Identity{}, err
		}
	}
	if err := os.Remove(o.Paths.Revoked()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return Identity{}, fmt.Errorf("clear the revoked mark: %w", err)
	}
	return Load(o.Paths, now)
}

// Load reads and re-checks a stored enrolment.
func Load(p state.Paths, now func() time.Time) (Identity, error) {
	if err := state.CheckPrivateFile(p.Key()); err != nil {
		return Identity{}, fmt.Errorf("node key: %w", err)
	}
	keyPEM, err := os.ReadFile(p.Key())
	if err != nil {
		return Identity{}, fmt.Errorf("node key: %w", err)
	}
	certPEM, err := os.ReadFile(p.Cert())
	if err != nil {
		return Identity{}, fmt.Errorf("node certificate: %w", err)
	}
	caPEM, err := os.ReadFile(p.CA())
	if err != nil {
		return Identity{}, fmt.Errorf("CA certificate: %w", err)
	}
	recJSON, err := os.ReadFile(p.Enrolment())
	if err != nil {
		return Identity{}, fmt.Errorf("enrolment record: %w", err)
	}
	var rec Record
	if err := json.Unmarshal(recJSON, &rec); err != nil {
		return Identity{}, fmt.Errorf("enrolment record: %w", err)
	}
	client, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return Identity{}, fmt.Errorf("node certificate and key: %w", err)
	}
	leaf, err := x509.ParseCertificate(client.Certificate[0])
	if err != nil {
		return Identity{}, fmt.Errorf("node certificate: %w", err)
	}
	ca, err := pin.ParseCertPEM(caPEM)
	if err != nil {
		return Identity{}, fmt.Errorf("CA certificate: %w", err)
	}
	if pin.Fingerprint(ca) != rec.CAFingerprint {
		return Identity{}, errors.New("stored CA does not match the enrolment's pinned fingerprint")
	}
	if now().After(leaf.NotAfter) {
		return Identity{}, fmt.Errorf("node certificate expired on %s; enrol the node again", leaf.NotAfter.UTC().Format(time.RFC3339))
	}
	client.Leaf = leaf
	return Identity{Record: rec, Client: client, CA: ca, Leaf: leaf}, nil
}

func decodeKeys(keys []contracts.SigningKey) (map[string]ed25519.PublicKey, error) {
	if len(keys) == 0 {
		return nil, errors.New("no fleet signing keys")
	}
	out := make(map[string]ed25519.PublicKey, len(keys))
	for _, k := range keys {
		if k.KeyID == "" {
			return nil, errors.New("fleet signing key without a keyId")
		}
		pub, err := contracts.PublicKeyFromB64(k.PublicKey)
		if err != nil {
			return nil, fmt.Errorf("fleet signing key %s: %w", k.KeyID, err)
		}
		out[k.KeyID] = pub
	}
	return out, nil
}
