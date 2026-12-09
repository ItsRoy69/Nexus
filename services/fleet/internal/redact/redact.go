// Package redact removes known secret patterns from text before it reaches run events, the
// database or logs (E12.4). Nodes redact first; the fleet redacts again.
package redact

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// MaxLineRunes is the longest line kept; longer lines are cut.
const MaxLineRunes = 1000

type rule struct {
	re   *regexp.Regexp
	with string
}

// Redactor holds the compiled patterns. It is safe for concurrent use.
type Redactor struct {
	rules []rule
}

// New compiles the patterns.
func New() *Redactor {
	return &Redactor{rules: []rule{
		{regexp.MustCompile(`(?i)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*`), "[REDACTED PRIVATE KEY]"},
		{regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://)[^/\s:@]+:[^/\s@]+@`), "${1}[REDACTED]@"},
		{regexp.MustCompile(`(?i)\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}`), "${1} [REDACTED]"},
		{regexp.MustCompile(`(?i)\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth)[A-Za-z0-9_.-]*)(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)`), "${1}${2}[REDACTED]"},
		{regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`), "[REDACTED AWS KEY]"},
		{regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`), "[REDACTED JWT]"},
		{regexp.MustCompile(`\bnexus-test\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`), "[REDACTED TOKEN]"},
		{regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,})`), "[REDACTED TOKEN]"},
	}}
}

// Line redacts one line, drops control characters (tabs stay) and cuts it to MaxLineRunes.
func (r *Redactor) Line(s string) string {
	s = strings.Map(func(ch rune) rune {
		if ch == '\t' {
			return ch
		}
		if unicode.IsControl(ch) {
			return -1
		}
		return ch
	}, strings.ToValidUTF8(s, "�"))
	for _, ru := range r.rules {
		s = ru.re.ReplaceAllString(s, ru.with)
	}
	if utf8.RuneCountInString(s) > MaxLineRunes {
		rs := []rune(s)
		s = string(rs[:MaxLineRunes-1]) + "…"
	}
	return s
}

// Lines redacts every line.
func (r *Redactor) Lines(in []string) []string {
	out := make([]string, 0, len(in))
	for _, l := range in {
		out = append(out, r.Line(l))
	}
	return out
}

// Value redacts every string inside a decoded JSON value, to a bounded depth.
func (r *Redactor) Value(v any) any { return r.value(v, 0) }

func (r *Redactor) value(v any, depth int) any {
	if depth > 8 {
		return "[TRUNCATED]"
	}
	switch x := v.(type) {
	case string:
		return r.Line(x)
	case []any:
		out := make([]any, 0, len(x))
		for _, e := range x {
			out = append(out, r.value(e, depth+1))
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[r.Line(k)] = r.value(e, depth+1)
		}
		return out
	default:
		return v
	}
}
