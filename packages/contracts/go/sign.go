package contracts

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
)

// B64URL is base64url without padding, the encoding for keys and signatures.
var B64URL = base64.RawURLEncoding

// Errors a node reports when it refuses a job; the agent maps them to step error codes.
var (
	ErrUnknownKey   = errors.New("job signed with an unknown key")
	ErrBadSignature = errors.New("job signature does not verify")
)

// PrivateKeyFromSeed builds an Ed25519 key from a base64url 32-byte seed.
func PrivateKeyFromSeed(seedB64u string) (ed25519.PrivateKey, error) {
	seed, err := B64URL.DecodeString(seedB64u)
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, errors.New("Ed25519 seed must be 32 bytes, base64url")
	}
	return ed25519.NewKeyFromSeed(seed), nil
}

// PublicKeyFromB64 decodes a base64url raw 32-byte Ed25519 public key.
func PublicKeyFromB64(s string) (ed25519.PublicKey, error) {
	raw, err := B64URL.DecodeString(s)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, errors.New("Ed25519 public key must be 32 bytes, base64url")
	}
	return ed25519.PublicKey(raw), nil
}

// SignJob signs the canonical JSON of job (C9: sig is Ed25519 over RFC 8785 JSON, base64url).
func SignJob(job Job, key ed25519.PrivateKey) (SignedJob, error) {
	c, err := CanonicalizeValue(job)
	if err != nil {
		return SignedJob{}, fmt.Errorf("sign job: %w", err)
	}
	return SignedJob{Job: job, Sig: B64URL.EncodeToString(ed25519.Sign(key, c))}, nil
}

// VerifySignedJobJSON checks a SignedJob exactly as received: the signature is checked over the
// canonical form of the raw job bytes, and only then is the job decoded, rejecting unknown fields.
func VerifySignedJobJSON(raw []byte, keys map[string]ed25519.PublicKey) (Job, error) {
	var env struct {
		Job json.RawMessage `json:"job"`
		Sig string          `json:"sig"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return Job{}, fmt.Errorf("signed job: %w", err)
	}
	var head struct {
		KeyID string `json:"keyId"`
	}
	if err := json.Unmarshal(env.Job, &head); err != nil {
		return Job{}, fmt.Errorf("signed job: %w", err)
	}
	pub, ok := keys[head.KeyID]
	if !ok {
		return Job{}, ErrUnknownKey
	}
	sig, err := B64URL.DecodeString(env.Sig)
	if err != nil {
		return Job{}, ErrBadSignature
	}
	c, err := Canonicalize(env.Job)
	if err != nil {
		return Job{}, fmt.Errorf("signed job: %w", err)
	}
	if !ed25519.Verify(pub, c, sig) {
		return Job{}, ErrBadSignature
	}
	var job Job
	dec := json.NewDecoder(bytes.NewReader(env.Job))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&job); err != nil {
		return Job{}, fmt.Errorf("signed job: %w", err)
	}
	return job, nil
}
