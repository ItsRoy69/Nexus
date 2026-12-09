package redact

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestLine(t *testing.T) {
	r := New()
	cases := []struct {
		in, mustNot, must string
	}{
		{"connecting to postgres://app:s3cretpass@db:5432/x", "s3cretpass", "postgres://[REDACTED]@db"},
		{"Authorization: Bearer abcdefghijklmnop", "abcdefghijklmnop", "[REDACTED]"},
		{"DB_PASSWORD=hunter2hunter2", "hunter2", "DB_PASSWORD=[REDACTED]"},
		{`api_key: "k-1234567890"`, "k-1234567890", "api_key: [REDACTED]"},
		{"key AKIAABCDEFGHIJKLMNOP used", "AKIAABCDEFGHIJKLMNOP", "[REDACTED AWS KEY]"},
		{"jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "eyJhbGci", "[REDACTED JWT]"},
		{"-----BEGIN EC PRIVATE KEY----- MHcCAQEE", "MHcCAQEE", "[REDACTED PRIVATE KEY]"},
		{"token ghp_abcdefghijklmnopqrstuvwxyz0123", "ghp_abcdef", "[REDACTED]"},
		{"slack xoxb-1234567890-abcdef", "xoxb-1234567890", "[REDACTED TOKEN]"},
		{"using nexus-test.site-1.abcdef now", "nexus-test.site-1", "[REDACTED TOKEN]"},
		{"bell\x07 and\x1b[31m colour\ttab", "\x07", "\ttab"},
		{"pulled checkout 2.4 (sha256 0a1b2c) in 1.2 s", "[REDACTED", "pulled checkout 2.4"},
	}
	for _, tc := range cases {
		got := r.Line(tc.in)
		if strings.Contains(got, tc.mustNot) || !strings.Contains(got, tc.must) {
			t.Errorf("Line(%q) = %q", tc.in, got)
		}
	}
	long := r.Line(strings.Repeat("é", 3000))
	if n := utf8.RuneCountInString(long); n != MaxLineRunes || !strings.HasSuffix(long, "…") {
		t.Errorf("long line kept %d runes", n)
	}
	if got := r.Line("bad \xff utf8"); !utf8.ValidString(got) {
		t.Errorf("invalid UTF-8 kept: %q", got)
	}
}

func TestValue(t *testing.T) {
	r := New()
	in := map[string]any{"cmd": "run --password=abcdefgh", "nested": []any{map[string]any{"url": "https://u:p4ssw0rd@x"}}, "n": 3.0}
	out := r.Value(in).(map[string]any)
	if s := out["cmd"].(string); strings.Contains(s, "abcdefgh") {
		t.Errorf("cmd %q", s)
	}
	if s := out["nested"].([]any)[0].(map[string]any)["url"].(string); strings.Contains(s, "p4ssw0rd") {
		t.Errorf("url %q", s)
	}
	if out["n"] != 3.0 {
		t.Errorf("number changed: %v", out["n"])
	}
	var deep any = "x"
	for i := 0; i < 20; i++ {
		deep = []any{deep}
	}
	if !strings.Contains(strings.Join(flatten(r.Value(deep)), ""), "[TRUNCATED]") {
		t.Error("deep value not truncated")
	}
}

func flatten(v any) []string {
	switch x := v.(type) {
	case []any:
		var out []string
		for _, e := range x {
			out = append(out, flatten(e)...)
		}
		return out
	case string:
		return []string{x}
	}
	return nil
}
