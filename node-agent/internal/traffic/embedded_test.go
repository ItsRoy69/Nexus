package traffic_test

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"nexus.local/node-agent/internal/traffic"
)

func upstream(t *testing.T, body string) int {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, body) }))
	t.Cleanup(srv.Close)
	return srv.Listener.Addr().(*net.TCPAddr).Port
}

func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}

func get(t *testing.T, port int, header map[string]string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:"+strconv.Itoa(port)+"/", nil)
	for k, v := range header {
		if k == "Host" {
			req.Host = v
		} else {
			req.Header.Set(k, v)
		}
	}
	c := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	resp, err := c.Do(req)
	if err != nil {
		return 0, err.Error()
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func TestEmbeddedSwitchIsAtomicAndRestores(t *testing.T) {
	ctx := context.Background()
	a, b := upstream(t, "v2.3"), upstream(t, "v2.4")
	state := filepath.Join(t.TempDir(), "routes.json")
	e := traffic.NewEmbedded("127.0.0.1", state)
	pub := freePort(t)
	r := traffic.Route{SiteKey: "aaaaaaaaaaaa", SiteID: "site-a", Service: "checkout", PublicPort: pub, Version: "2.3", UpstreamPort: a}
	if err := e.Switch(ctx, r); err != nil {
		t.Fatal(err)
	}
	if code, body := get(t, pub, nil); code != 200 || body != "v2.3" {
		t.Fatalf("before switch: %d %q", code, body)
	}
	r.Version, r.UpstreamPort = "2.4", b
	if err := e.Switch(ctx, r); err != nil {
		t.Fatal(err)
	}
	if code, body := get(t, pub, nil); code != 200 || body != "v2.4" {
		t.Fatalf("after switch: %d %q", code, body)
	}
	cur, ok, err := e.Current(ctx, "aaaaaaaaaaaa", "checkout")
	if err != nil || !ok || cur.Version != "2.4" || cur.UpstreamPort != b {
		t.Fatalf("current %+v %v %v", cur, ok, err)
	}
	// Another service can't take the port.
	err = e.Switch(ctx, traffic.Route{SiteKey: "aaaaaaaaaaaa", Service: "payments", PublicPort: pub, Version: "1.8", UpstreamPort: a})
	if !errors.Is(err, traffic.ErrPortInUse) {
		t.Fatalf("err = %v, want ErrPortInUse", err)
	}
	// A restarted agent serves the same version from the saved routes.
	e.Close()
	e2 := traffic.NewEmbedded("127.0.0.1", state)
	defer e2.Close()
	if err := e2.Restore(ctx); err != nil {
		t.Fatal(err)
	}
	if code, body := get(t, pub, nil); code != 200 || body != "v2.4" {
		t.Fatalf("after restore: %d %q", code, body)
	}
	if err := e2.Remove(ctx, "aaaaaaaaaaaa", "checkout"); err != nil {
		t.Fatal(err)
	}
	if code, _ := get(t, pub, nil); code != 0 {
		t.Fatalf("port still served after remove: %d", code)
	}
}

func TestEmbeddedSitesShareAPort(t *testing.T) {
	ctx := context.Background()
	a, b := upstream(t, "site-a"), upstream(t, "site-b")
	e := traffic.NewEmbedded("127.0.0.1", "")
	defer e.Close()
	pub := freePort(t)
	if err := e.Switch(ctx, traffic.Route{SiteKey: "aaaaaaaaaaaa", SiteID: "site-a", Service: "checkout", PublicPort: pub, Version: "2.3", UpstreamPort: a}); err != nil {
		t.Fatal(err)
	}
	if err := e.Switch(ctx, traffic.Route{SiteKey: "bbbbbbbbbbbb", SiteID: "site-b", Service: "checkout", PublicPort: pub, Version: "2.4", UpstreamPort: b}); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		header map[string]string
		code   int
		body   string
	}{
		{map[string]string{traffic.SiteHeader: "aaaaaaaaaaaa"}, 200, "site-a"},
		{map[string]string{traffic.SiteHeader: "site-b"}, 200, "site-b"},
		{map[string]string{"Host": "bbbbbbbbbbbb.checkout.internal"}, 200, "site-b"},
		{map[string]string{traffic.SiteHeader: "site-z"}, http.StatusMisdirectedRequest, ""},
		{nil, http.StatusMisdirectedRequest, ""},
	}
	for _, tc := range cases {
		code, body := get(t, pub, tc.header)
		if code != tc.code || (tc.body != "" && body != tc.body) {
			t.Errorf("%v: %d %q, want %d %q", tc.header, code, body, tc.code, tc.body)
		}
	}
	if err := e.Remove(ctx, "bbbbbbbbbbbb", "checkout"); err != nil {
		t.Fatal(err)
	}
	if code, body := get(t, pub, nil); code != 200 || body != "site-a" {
		t.Fatalf("one site left: %d %q", code, body)
	}
}
