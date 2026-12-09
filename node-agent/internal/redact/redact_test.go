package redact_test

import (
	"strings"
	"testing"

	"nexus.local/node-agent/internal/redact"
)

func TestRedaction(t *testing.T) {
	r := redact.New("enrol-token-0123456789abcdef", "abc") // "abc" is too short to mask
	cases := []struct{ in, leak string }{
		{"using token enrol-token-0123456789abcdef now", "enrol-token-0123456789abcdef"},
		{"password=hunter2hunter2", "hunter2hunter2"},
		{`DB_PASSWORD: "s3cr3t value"`, "s3cr3t value"},
		{"api_key=AKIAABCDEFGHIJKLMNOP", "AKIAABCDEFGHIJKLMNOP"},
		{"aws AKIAABCDEFGHIJKLMNOP leaked", "AKIAABCDEFGHIJKLMNOP"},
		{"Authorization: Bearer eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl", "eyJzdWIiOi"},
		{"curl -H 'authorization: token ghp_0123456789abcdefghijklmnopqrstuvwxyz'", "ghp_0123456789"},
		{"connecting to postgres://nexus:pa55word@db:5432/nexus", "pa55word"},
		{"jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "dozjgNryP4J3"},
		{"slack xoxb-1234567890-abcdefghij", "xoxb-1234567890"},
		{"openai sk-proj-abcdefghijklmnopqrstuvwxyz", "sk-proj-abcdef"},
		{"test token nexus-test.eyJzaXRlIjoiYSJ9.c2lnbmF0dXJl", "nexus-test.eyJ"},
		{"-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIB\n-----END EC PRIVATE KEY-----", "MHcCAQEEIB"},
		{"client_secret=abc123def456&grant=x", "abc123def456"},
	}
	for _, tc := range cases {
		got := r.String(tc.in)
		if strings.Contains(got, tc.leak) {
			t.Errorf("String(%q) = %q still contains %q", tc.in, got, tc.leak)
		}
		if !strings.Contains(got, "REDACTED") {
			t.Errorf("String(%q) = %q has no mask", tc.in, got)
		}
	}
	for _, keep := range []string{"suite passed: 42 cases in 150s", "GET /healthz 200 3ms", "the abc service"} {
		if got := r.String(keep); got != keep {
			t.Errorf("String(%q) changed ordinary text to %q", keep, got)
		}
	}
	r.AddSecret("db-pass-0123456789")
	r.AddSecret("db-pass-0123456789-and-more")
	if got := r.String("x db-pass-0123456789-and-more y"); strings.Contains(got, "and-more") {
		t.Errorf("a secret containing another was masked in part: %q", got)
	}
	if got := r.Lines([]string{"token=abcdefgh123", "ok"}); got[0] == "token=abcdefgh123" || got[1] != "ok" {
		t.Errorf("Lines = %q", got)
	}
}
