package webhook

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Vectors computed with hmacSignature from packages/contracts/dist/crypto.js (node), so the
// cloud's verifyHmacSignature accepts what the fleet sends.
func TestSignatureMatchesTypeScript(t *testing.T) {
	secret := []byte("test-run-events-secret-0123456789")
	cases := []struct{ body, want string }{
		{`{"runId":"run_01KEQ0000000000000000000R1","siteId":"site-1","taskId":"tsk_01KEQ0000000000000000000T1","seq":1,"type":"run.ready","at":"2026-12-08T10:00:00.000Z"}`,
			"sha256=9718b2fbecc1041f0badfd30baf8bf93a36ba58aa4d6367f6ebc8605ea9ad9d6"},
		{`{"message":"Queued, 2 ahead — ünïcødé ✓"}`,
			"sha256=41ce6fb82182683e916d83983935122b1eb235f0fbf1f15998b40a63a22a45de"},
	}
	for _, tc := range cases {
		if got := Signature(secret, "1765188000", []byte(tc.body)); got != tc.want {
			t.Errorf("Signature = %s, want %s", got, tc.want)
		}
	}
	if Signature(secret, "1765188001", []byte(cases[0].body)) == cases[0].want {
		t.Error("the timestamp must be part of the signature")
	}
}

func TestBackoff(t *testing.T) {
	want := []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second, 32 * time.Second, time.Minute, time.Minute, time.Minute}
	for i, w := range want {
		if got := Backoff(i + 1); got != w {
			t.Errorf("Backoff(%d) = %v, want %v", i+1, got, w)
		}
	}
	if Backoff(0) != time.Second || Backoff(1000) != time.Minute {
		t.Error("Backoff bounds")
	}
}

func TestSend(t *testing.T) {
	secret := "test-run-events-secret-0123456789"
	now := time.Unix(1765188000, 0)
	body := []byte(`{"runId":"run_1","seq":1}`)
	var gotHeaders http.Header
	var gotBody []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotHeaders = r.Header.Clone()
		gotBody, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer srv.Close()
	s := NewSender(secret, 2*time.Second)
	if err := s.Send(context.Background(), srv.URL+"/fleet-events", body, now); err != nil {
		t.Fatalf("Send: %v", err)
	}
	if gotHeaders.Get("X-Nexus-Timestamp") != "1765188000" ||
		gotHeaders.Get("X-Nexus-Signature") != Signature([]byte(secret), "1765188000", body) ||
		gotHeaders.Get("Content-Type") != "application/json" || string(gotBody) != string(body) {
		t.Errorf("headers %v body %s", gotHeaders, gotBody)
	}
}

func TestSendFailures(t *testing.T) {
	cases := []struct {
		name    string
		handler http.HandlerFunc
	}{
		{"server error", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusInternalServerError) }},
		{"redirect is not followed", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/elsewhere", http.StatusFound) }},
		{"client error", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusUnauthorized) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(tc.handler)
			defer srv.Close()
			err := NewSender("test-run-events-secret-0123456789", time.Second).Send(context.Background(), srv.URL, []byte("{}"), time.Now())
			if !errors.Is(err, ErrStatus) {
				t.Fatalf("want ErrStatus, got %v", err)
			}
		})
	}
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { time.Sleep(300 * time.Millisecond) }))
	defer srv.Close()
	err := NewSender("test-run-events-secret-0123456789", 50*time.Millisecond).Send(context.Background(), srv.URL+"/secret-path", []byte("{}"), time.Now())
	if err == nil || strings.Contains(err.Error(), "secret-path") {
		t.Fatalf("timeout error %v must exist and not carry the URL", err)
	}
}

func TestValidCallbackURL(t *testing.T) {
	for raw, ok := range map[string]bool{
		"http://cloud:8080/fleet/v1/events": true, "https://nexus.example/x": true,
		"ftp://x/y": false, "http://u:p@cloud/x": false, "/relative": false, "": false,
	} {
		if ValidCallbackURL(raw) != ok {
			t.Errorf("ValidCallbackURL(%q) != %v", raw, ok)
		}
	}
}
