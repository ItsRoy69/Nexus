package health_test

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"nexus.local/node-agent/internal/health"
)

func serve(t *testing.T, h http.HandlerFunc) int {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	_, p, _ := net.SplitHostPort(srv.Listener.Addr().String())
	port, _ := strconv.Atoi(p)
	return port
}

func spec(port int, path string) health.Spec {
	return health.Spec{Port: port, Path: path, ExpectStatus: 200, Probes: 3, Interval: 10 * time.Millisecond, Timeout: 500 * time.Millisecond}
}

func TestHealthPass(t *testing.T) {
	var seenPath atomic.Value
	port := serve(t, func(w http.ResponseWriter, r *http.Request) {
		seenPath.Store(r.URL.Path)
		w.WriteHeader(200)
	})
	probes, passed, err := health.Check(context.Background(), spec(port, "/healthz"))
	if err != nil || !passed || len(probes) != 3 {
		t.Fatalf("probes=%v passed=%v err=%v", probes, passed, err)
	}
	if seenPath.Load() != "/healthz" {
		t.Fatalf("probed %v", seenPath.Load())
	}
}

func TestHealthFailsWhenAnyProbeFails(t *testing.T) {
	var n atomic.Int32
	port := serve(t, func(w http.ResponseWriter, _ *http.Request) {
		if n.Add(1) == 2 {
			w.WriteHeader(500)
			return
		}
		w.WriteHeader(200)
	})
	probes, passed, err := health.Check(context.Background(), spec(port, "/healthz"))
	if err != nil || passed || probes[1].Status != 500 {
		t.Fatalf("probes=%v passed=%v err=%v", probes, passed, err)
	}
}

func TestHealthDoesNotFollowRedirects(t *testing.T) {
	port := serve(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data", http.StatusFound)
	})
	probes, passed, err := health.Check(context.Background(), spec(port, "/healthz"))
	if err != nil || passed || probes[0].Status != http.StatusFound {
		t.Fatalf("probes=%v passed=%v err=%v", probes, passed, err)
	}
}

func TestHealthNoAnswerIsStatusZero(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	probes, passed, err := health.Check(context.Background(), spec(port, "/healthz"))
	if err != nil || passed || probes[0].Status != 0 {
		t.Fatalf("probes=%v passed=%v err=%v", probes, passed, err)
	}
}

func TestHealthIsPathOnly(t *testing.T) {
	for _, p := range []string{"http://169.254.169.254/", "//evil.example/x", "/../admin", "healthz", "/x?y", ""} {
		if _, _, err := health.Check(context.Background(), spec(8080, p)); !errors.Is(err, health.ErrBadPath) {
			t.Errorf("Check(%q) err = %v, want ErrBadPath", p, err)
		}
	}
}

func TestHealthStopsWhenCanceled(t *testing.T) {
	port := serve(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) })
	ctx, cancel := context.WithCancel(context.Background())
	s := spec(port, "/healthz")
	s.Probes, s.Interval = 10, time.Second
	time.AfterFunc(50*time.Millisecond, cancel)
	start := time.Now()
	_, passed, err := health.Check(ctx, s)
	if passed || err == nil || time.Since(start) > 3*time.Second {
		t.Fatalf("passed=%v err=%v after %s", passed, err, time.Since(start))
	}
}
