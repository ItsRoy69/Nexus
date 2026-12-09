package contracts

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"os"
	"regexp"
	"testing"
	"time"
)

type vectorFile struct {
	Canonical []struct {
		Name        string `json:"name"`
		Input       string `json:"input"`
		IntegerOnly bool   `json:"integerOnly"`
		Canonical   string `json:"canonical"`
		SHA256      string `json:"sha256"`
	} `json:"canonical"`
	PlanHash struct {
		Actions  json.RawMessage `json:"actions"`
		Steps    []Step          `json:"steps"`
		Chosen   json.RawMessage `json:"chosen"`
		Expected string          `json:"expected"`
	} `json:"planHash"`
	Signing struct {
		SeedB64u      string          `json:"seedB64u"`
		PublicKeyB64u string          `json:"publicKeyB64u"`
		Job           json.RawMessage `json:"job"`
		Canonical     string          `json:"canonical"`
		Sig           string          `json:"sig"`
	} `json:"signing"`
}

func loadVectors(t *testing.T) vectorFile {
	t.Helper()
	raw, err := os.ReadFile("../testdata/jcs/vectors.json")
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var v vectorFile
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("parse vectors: %v", err)
	}
	return v
}

func TestCanonicalMatchesTypeScript(t *testing.T) {
	for _, tc := range loadVectors(t).Canonical {
		t.Run(tc.Name, func(t *testing.T) {
			got, err := Canonicalize([]byte(tc.Input))
			if !tc.IntegerOnly {
				if !errors.Is(err, ErrNonInteger) {
					t.Fatalf("want ErrNonInteger for fractions, got %v", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("canonicalize: %v", err)
			}
			if string(got) != tc.Canonical {
				t.Fatalf("canonical mismatch\n got %s\nwant %s", got, tc.Canonical)
			}
			if SHA256Hex(got) != tc.SHA256 {
				t.Fatalf("sha256 mismatch")
			}
		})
	}
}

func TestPlanHashMatchesTypeScript(t *testing.T) {
	v := loadVectors(t).PlanHash
	got, err := PlanHash(v.Actions, v.Steps, v.Chosen)
	if err != nil {
		t.Fatalf("plan hash: %v", err)
	}
	if got != v.Expected {
		t.Fatalf("plan hash mismatch: got %s want %s", got, v.Expected)
	}
}

func TestSigningMatchesTypeScript(t *testing.T) {
	v := loadVectors(t).Signing
	key, err := PrivateKeyFromSeed(v.SeedB64u)
	if err != nil {
		t.Fatal(err)
	}
	pub, err := PublicKeyFromB64(v.PublicKeyB64u)
	if err != nil {
		t.Fatal(err)
	}
	var job Job
	if err := json.Unmarshal(v.Job, &job); err != nil {
		t.Fatal(err)
	}
	signed, err := SignJob(job, key)
	if err != nil {
		t.Fatal(err)
	}
	if signed.Sig != v.Sig {
		t.Fatalf("signature differs from TypeScript: got %s want %s", signed.Sig, v.Sig)
	}
	raw, _ := json.Marshal(signed)
	keys := map[string]ed25519.PublicKey{job.KeyID: pub}
	if _, err := VerifySignedJobJSON(raw, keys); err != nil {
		t.Fatalf("verify: %v", err)
	}
}

func TestVerifyRejectsTamperingAndUnknownKeys(t *testing.T) {
	v := loadVectors(t).Signing
	pub, _ := PublicKeyFromB64(v.PublicKeyB64u)
	var job Job
	_ = json.Unmarshal(v.Job, &job)
	key, _ := PrivateKeyFromSeed(v.SeedB64u)
	signed, _ := SignJob(job, key)

	tampered := signed
	tampered.Job.NodeID = "nod_SOMEONEELSE00000000000000"
	raw, _ := json.Marshal(tampered)
	if _, err := VerifySignedJobJSON(raw, map[string]ed25519.PublicKey{job.KeyID: pub}); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("tampered job: want ErrBadSignature, got %v", err)
	}
	raw, _ = json.Marshal(signed)
	if _, err := VerifySignedJobJSON(raw, map[string]ed25519.PublicKey{"other": pub}); !errors.Is(err, ErrUnknownKey) {
		t.Fatalf("unknown key: want ErrUnknownKey, got %v", err)
	}
	withExtra := []byte(`{"job":` + string(v.Job[:len(v.Job)-1]) + `,"cmd":"rm -rf /"},"sig":"` + signed.Sig + `"}`)
	if _, err := VerifySignedJobJSON(withExtra, map[string]ed25519.PublicKey{job.KeyID: pub}); err == nil {
		t.Fatal("a job with an extra field must not verify")
	}
}

func TestNewID(t *testing.T) {
	id := NewID("job", time.Unix(1796739697, 0))
	if !regexp.MustCompile(`^job_[0-9A-HJKMNP-TV-Z]{26}$`).MatchString(id) {
		t.Fatalf("bad id %s", id)
	}
}
