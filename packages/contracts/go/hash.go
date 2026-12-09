package contracts

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
)

// SHA256Hex returns the lowercase hex SHA-256 of b.
func SHA256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// HashCanonical returns the SHA-256 of the canonical JSON of v.
func HashCanonical(v any) (string, error) {
	c, err := CanonicalizeValue(v)
	if err != nil {
		return "", err
	}
	return SHA256Hex(c), nil
}

// PlanHash is the sha256 of the RFC 8785 JSON of {actions, steps, chosen} (design.md, D3).
// actions and chosen are hashed exactly as the cloud sent them; steps are the fleet's own
// expansion, so POST /runs refuses a plan whose steps the fleet would not produce.
func PlanHash(actions json.RawMessage, steps []Step, chosen json.RawMessage) (string, error) {
	stepsJSON, err := json.Marshal(steps)
	if err != nil {
		return "", fmt.Errorf("plan hash: marshal steps: %w", err)
	}
	doc := fmt.Appendf(nil, `{"actions":%s,"steps":%s,"chosen":%s}`, actions, stepsJSON, chosen)
	c, err := Canonicalize(doc)
	if err != nil {
		return "", fmt.Errorf("plan hash: %w", err)
	}
	return SHA256Hex(c), nil
}
