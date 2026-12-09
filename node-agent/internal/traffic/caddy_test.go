package traffic_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"

	"nexus.local/node-agent/internal/traffic"
)

// fakeCaddy implements the slice of Caddy's admin API the adapter uses: /config/<path> (GET,
// POST, DELETE) and /id/<@id>/<path> (GET, PATCH), over one JSON tree.
type fakeCaddy struct {
	mu          sync.Mutex
	root        any
	ignorePatch bool
	calls       []string
}

func (f *fakeCaddy) find(node any, id string) any {
	switch n := node.(type) {
	case map[string]any:
		if n["@id"] == id {
			return n
		}
		for _, v := range n {
			if r := f.find(v, id); r != nil {
				return r
			}
		}
	case []any:
		for _, v := range n {
			if r := f.find(v, id); r != nil {
				return r
			}
		}
	}
	return nil
}

func walk(node any, parts []string) (any, bool) {
	for _, p := range parts {
		switch n := node.(type) {
		case map[string]any:
			v, ok := n[p]
			if !ok {
				return nil, false
			}
			node = v
		case []any:
			i, err := strconv.Atoi(p)
			if err != nil || i < 0 || i >= len(n) {
				return nil, false
			}
			node = n[i]
		default:
			return nil, false
		}
	}
	return node, true
}

func split(p string) []string {
	p = strings.Trim(p, "/")
	if p == "" {
		return nil
	}
	return strings.Split(p, "/")
}

func (f *fakeCaddy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, r.Method+" "+r.URL.Path)
	var body any
	if r.Body != nil {
		b, _ := io.ReadAll(r.Body)
		if len(b) > 0 {
			if err := json.Unmarshal(b, &body); err != nil {
				http.Error(w, "bad json", http.StatusBadRequest)
				return
			}
		}
	}
	var base any
	var parts []string
	switch {
	case strings.HasPrefix(r.URL.Path, "/config"):
		base, parts = f.root, split(strings.TrimPrefix(r.URL.Path, "/config"))
	case strings.HasPrefix(r.URL.Path, "/id/"):
		rest := split(strings.TrimPrefix(r.URL.Path, "/id/"))
		base = f.find(f.root, rest[0])
		if base == nil {
			http.Error(w, "unknown object ID", http.StatusNotFound)
			return
		}
		parts = rest[1:]
	default:
		http.NotFound(w, r)
		return
	}
	switch r.Method {
	case http.MethodGet:
		v, ok := walk(base, parts)
		if !ok {
			v = nil
		}
		_ = json.NewEncoder(w).Encode(v)
	case http.MethodPost, http.MethodPatch:
		if r.Method == http.MethodPatch && f.ignorePatch {
			return
		}
		if len(parts) == 0 && strings.HasPrefix(r.URL.Path, "/config") {
			f.root = body
			return
		}
		parent, ok := walk(base, parts[:len(parts)-1])
		m, isMap := parent.(map[string]any)
		if !ok || !isMap {
			http.Error(w, "invalid traversal path", http.StatusBadRequest)
			return
		}
		key := parts[len(parts)-1]
		if _, exists := m[key]; r.Method == http.MethodPatch && !exists {
			http.Error(w, "no value to patch", http.StatusBadRequest)
			return
		}
		m[key] = body
	case http.MethodDelete:
		parent, ok := walk(base, parts[:len(parts)-1])
		m, isMap := parent.(map[string]any)
		if !ok || !isMap {
			http.Error(w, "invalid traversal path", http.StatusBadRequest)
			return
		}
		delete(m, parts[len(parts)-1])
	}
}

func (f *fakeCaddy) json(t *testing.T) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	b, err := json.Marshal(f.root)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestCaddySwitchCreatesThenPatches(t *testing.T) {
	ctx := context.Background()
	for _, start := range []string{`null`, `{"apps":{"http":{"servers":{"site":{"listen":[":443"]}}}}}`} {
		fc := &fakeCaddy{}
		if err := json.Unmarshal([]byte(start), &fc.root); err != nil {
			t.Fatal(err)
		}
		srv := httptest.NewServer(fc)
		c, err := traffic.NewCaddy(srv.URL)
		if err != nil {
			t.Fatal(err)
		}
		r := traffic.Route{SiteKey: "aaaaaaaaaaaa", Service: "checkout", PublicPort: 8080, Version: "2.3", UpstreamPort: 20001}
		if err := c.Switch(ctx, r); err != nil {
			t.Fatalf("create from %s: %v", start, err)
		}
		cfg := fc.json(t)
		if !strings.Contains(cfg, `"nexus-aaaaaaaaaaaa-checkout"`) || !strings.Contains(cfg, `"dial":"127.0.0.1:20001"`) || !strings.Contains(cfg, `":8080"`) {
			t.Fatalf("config after create: %s", cfg)
		}
		if strings.Contains(start, `"site"`) && !strings.Contains(cfg, `":443"`) {
			t.Fatalf("create replaced an existing server: %s", cfg)
		}
		r.Version, r.UpstreamPort = "2.4", 20002
		if err := c.Switch(ctx, r); err != nil {
			t.Fatal(err)
		}
		cur, ok, err := c.Current(ctx, "aaaaaaaaaaaa", "checkout")
		if err != nil || !ok || cur.UpstreamPort != 20002 {
			t.Fatalf("current %+v %v %v", cur, ok, err)
		}
		if err := c.Remove(ctx, "aaaaaaaaaaaa", "checkout"); err != nil {
			t.Fatal(err)
		}
		if _, ok, _ := c.Current(ctx, "aaaaaaaaaaaa", "checkout"); ok {
			t.Fatal("route still there after remove")
		}
		srv.Close()
	}
}

func TestCaddyUnconfirmedSwitch(t *testing.T) {
	ctx := context.Background()
	fc := &fakeCaddy{}
	srv := httptest.NewServer(fc)
	defer srv.Close()
	c, _ := traffic.NewCaddy(srv.URL)
	r := traffic.Route{SiteKey: "aaaaaaaaaaaa", Service: "checkout", PublicPort: 8080, Version: "2.3", UpstreamPort: 20001}
	if err := c.Switch(ctx, r); err != nil {
		t.Fatal(err)
	}
	fc.ignorePatch = true // Caddy answers 200 but the change never lands
	r.UpstreamPort = 20002
	if err := c.Switch(ctx, r); !errors.Is(err, traffic.ErrUnconfirmed) {
		t.Fatalf("err = %v, want ErrUnconfirmed", err)
	}
	srv.Close() // the admin API is gone
	if err := c.Switch(ctx, r); !errors.Is(err, traffic.ErrUnconfirmed) {
		t.Fatalf("err = %v, want ErrUnconfirmed when the admin API can't be reached", err)
	}
}

func TestCaddyAdminMustBeLocal(t *testing.T) {
	for addr, ok := range map[string]bool{
		"http://127.0.0.1:2019": true, "http://localhost:2019": true, "http://[::1]:2019": true,
		"http://10.0.0.5:2019": false, "http://caddy:2019": false, "https://127.0.0.1:2019": false, "unix:///run/caddy.sock": false,
	} {
		if _, err := traffic.NewCaddy(addr); (err == nil) != ok {
			t.Errorf("NewCaddy(%q) err = %v, want ok=%v", addr, err, ok)
		}
	}
}
