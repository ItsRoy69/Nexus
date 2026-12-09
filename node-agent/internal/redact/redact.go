// Package redact removes secrets from text before it reaches logs, events or receipts (E12.4).
package redact

import (
	"regexp"
	"sort"
	"strings"
	"sync"
)

const mask = "[REDACTED]"

type rule struct {
	re   *regexp.Regexp
	repl string
}

// Redactor replaces known secret values and common secret patterns.
type Redactor struct {
	mu      sync.RWMutex
	secrets []string
	rules   []rule
}

// New returns a redactor that also masks the given exact values.
func New(secrets ...string) *Redactor {
	r := &Redactor{rules: defaultRules()}
	for _, s := range secrets {
		r.AddSecret(s)
	}
	return r
}

func defaultRules() []rule {
	return []rule{
		{regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY-----|$)`), "[REDACTED PRIVATE KEY]"},
		{regexp.MustCompile(`(?i)(authorization\s*[:=]\s*)(bearer|basic|token)\s+[^\s"',;]+`), "${1}${2} " + mask},
		{regexp.MustCompile(`(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{8,}`), "Bearer " + mask},
		{regexp.MustCompile(`(?i)\b((?:[a-z0-9_]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)s?[a-z0-9_]*)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)`), "${1}" + mask},
		{regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://)[^/\s:@]+:[^/\s@]+@`), "${1}" + mask + "@"},
		{regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`), mask},
		{regexp.MustCompile(`\bnexus-test\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`), mask},
		{regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`), mask},
		{regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9]{30,}\b`), mask},
		{regexp.MustCompile(`\bxox[abprs]-[A-Za-z0-9-]{10,}`), mask},
		{regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{20,}`), mask},
	}
}

// AddSecret masks every later occurrence of s. Values shorter than six characters are ignored:
// masking them would garble ordinary text.
func (r *Redactor) AddSecret(s string) {
	s = strings.TrimSpace(s)
	if len(s) < 6 {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, have := range r.secrets {
		if have == s {
			return
		}
	}
	r.secrets = append(r.secrets, s)
	// Longer values first, so a secret that contains another is masked whole.
	sort.SliceStable(r.secrets, func(i, j int) bool { return len(r.secrets[i]) > len(r.secrets[j]) })
}

// String returns s with secrets masked.
func (r *Redactor) String(s string) string {
	if r == nil || s == "" {
		return s
	}
	r.mu.RLock()
	for _, secret := range r.secrets {
		s = strings.ReplaceAll(s, secret, mask)
	}
	r.mu.RUnlock()
	for _, rl := range r.rules {
		s = rl.re.ReplaceAllString(s, rl.repl)
	}
	return s
}

// Lines masks each line.
func (r *Redactor) Lines(lines []string) []string {
	out := make([]string, len(lines))
	for i, l := range lines {
		out[i] = r.String(l)
	}
	return out
}
