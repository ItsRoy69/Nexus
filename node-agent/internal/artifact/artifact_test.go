package artifact_test

import (
	"archive/tar"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/artifact"
	"nexus.local/node-agent/internal/testkit"
)

func writeArchive(t *testing.T, entries ...testkit.TarEntry) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "a.tgz")
	if err := os.WriteFile(p, testkit.Tarball(t, entries...), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestExtractSafeArchive(t *testing.T) {
	archive := writeArchive(t,
		testkit.TarEntry{Name: "./", Type: tar.TypeDir, Mode: 0o755},
		testkit.TarEntry{Name: "package.json", Body: `{"main":"server.js"}`},
		testkit.TarEntry{Name: "bin/run", Body: "#!/bin/sh\n", Mode: 0o755},
		testkit.TarEntry{Name: "lib/a.js", Body: "a"},
		testkit.TarEntry{Name: "lib/link.js", Type: tar.TypeSymlink, Linkname: "a.js"},
		testkit.TarEntry{Name: "top.js", Type: tar.TypeSymlink, Linkname: "lib/a.js"},
	)
	dest := filepath.Join(t.TempDir(), "rel", "checkout", "2.4")
	if err := os.MkdirAll(dest, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dest, "stale"), []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := artifact.Extract(context.Background(), archive, dest, artifact.DefaultLimits()); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(dest, "top.js")); err != nil || string(b) != "a" {
		t.Fatalf("symlink inside the release: %q %v", b, err)
	}
	if fi, err := os.Stat(filepath.Join(dest, "bin/run")); err != nil || fi.Mode().Perm() != 0o755 {
		t.Fatalf("executable bit: %v %v", fi, err)
	}
	if _, err := os.Stat(filepath.Join(dest, "stale")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the old release folder was not replaced")
	}
}

func TestExtractRefusesUnsafeArchives(t *testing.T) {
	small := artifact.Limits{MaxFiles: 3, MaxTotalBytes: 10, MaxFileBytes: 6}
	cases := []struct {
		name    string
		lim     artifact.Limits
		entries []testkit.TarEntry
	}{
		{"absolute path", artifact.DefaultLimits(), []testkit.TarEntry{{Name: "/etc/cron.d/evil", Body: "x"}}},
		{"dot-dot", artifact.DefaultLimits(), []testkit.TarEntry{{Name: "../../evil", Body: "x"}}},
		{"dot-dot inside", artifact.DefaultLimits(), []testkit.TarEntry{{Name: "a/../../evil", Body: "x"}}},
		{"absolute symlink", artifact.DefaultLimits(), []testkit.TarEntry{{Name: "etc", Type: tar.TypeSymlink, Linkname: "/etc"}}},
		{"escaping symlink", artifact.DefaultLimits(), []testkit.TarEntry{{Name: "a/up", Type: tar.TypeSymlink, Linkname: "../../.."}}},
		{"write through an escaping symlink", artifact.DefaultLimits(), []testkit.TarEntry{
			{Name: "d", Type: tar.TypeSymlink, Linkname: "."},
			{Name: "d/x", Type: tar.TypeSymlink, Linkname: ".."},
		}},
		{"chained symlink escape", artifact.DefaultLimits(), []testkit.TarEntry{
			{Name: "x", Type: tar.TypeSymlink, Linkname: "."},
			{Name: "y", Type: tar.TypeSymlink, Linkname: "x/../etc"},
		}},
		{"file through a symlinked folder", artifact.DefaultLimits(), []testkit.TarEntry{
			{Name: "sub", Type: tar.TypeDir},
			{Name: "sub/out", Type: tar.TypeSymlink, Linkname: "../../.."},
			{Name: "sub/out/evil", Body: "x"},
		}},
		{"hard link", artifact.DefaultLimits(), []testkit.TarEntry{{Name: "passwd", Type: tar.TypeLink, Linkname: "/etc/passwd"}}},
		{"device", artifact.DefaultLimits(), []testkit.TarEntry{{Name: "dev", Type: tar.TypeChar}}},
		{"fifo", artifact.DefaultLimits(), []testkit.TarEntry{{Name: "fifo", Type: tar.TypeFifo}}},
		{"file over the size limit", small, []testkit.TarEntry{{Name: "big", Body: "1234567"}}},
		{"archive over the total limit", small, []testkit.TarEntry{{Name: "a", Body: "123456"}, {Name: "b", Body: "123456"}}},
		{"too many entries", small, []testkit.TarEntry{{Name: "a"}, {Name: "b"}, {Name: "c"}, {Name: "d"}}},
		{"duplicate entry", artifact.DefaultLimits(), []testkit.TarEntry{{Name: "a", Body: "1"}, {Name: "a", Body: "2"}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			outside := t.TempDir()
			dest := filepath.Join(outside, "release")
			err := artifact.Extract(context.Background(), writeArchive(t, tc.entries...), dest, tc.lim)
			if err == nil {
				t.Fatal("unsafe archive was unpacked")
			}
			if _, statErr := os.Stat(dest); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatal("a refused archive left a release folder behind")
			}
			left, _ := os.ReadDir(outside)
			if len(left) != 0 {
				t.Fatalf("a refused archive left %d entries beside the release", len(left))
			}
		})
	}
}

func TestExtractRefusesNonGzip(t *testing.T) {
	p := filepath.Join(t.TempDir(), "x.tgz")
	if err := os.WriteFile(p, []byte("not a tarball"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := artifact.Extract(context.Background(), p, filepath.Join(t.TempDir(), "r"), artifact.DefaultLimits()); err == nil {
		t.Fatal("accepted a non-gzip file")
	}
}

func digest(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func TestFetchVerifiesAndCaches(t *testing.T) {
	body := testkit.Tarball(t, testkit.TarEntry{Name: "app.py", Body: "print(1)"})
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = w.Write(body)
	}))
	defer srv.Close()
	f := artifact.NewFetcher(t.TempDir(), 1<<20)
	a := contracts.Artifact{Type: "tarball", Ref: srv.URL + "/payments-1.8.tgz", SHA256: digest(body)}
	res, err := f.Fetch(context.Background(), a)
	if err != nil || res.Cached || res.Bytes != int64(len(body)) || res.Digest != "sha256:"+a.SHA256 {
		t.Fatalf("first fetch: %+v %v", res, err)
	}
	res, err = f.Fetch(context.Background(), a)
	if err != nil || !res.Cached || hits.Load() != 1 {
		t.Fatalf("second fetch should come from the verified cache: %+v %v hits=%d", res, err, hits.Load())
	}
	// A corrupted cache entry is never used: it is fetched again.
	if err := os.WriteFile(res.Path, []byte("tampered"), 0o600); err != nil {
		t.Fatal(err)
	}
	if res, err = f.Fetch(context.Background(), a); err != nil || res.Cached || hits.Load() != 2 {
		t.Fatalf("after cache tampering: %+v %v hits=%d", res, err, hits.Load())
	}
}

func TestFetchDigestMismatch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("evil")) }))
	defer srv.Close()
	cache := t.TempDir()
	f := artifact.NewFetcher(cache, 1<<20)
	_, err := f.Fetch(context.Background(), contracts.Artifact{Type: "tarball", Ref: srv.URL + "/x.tgz", SHA256: testkit.SHA})
	if !errors.Is(err, artifact.ErrDigestMismatch) {
		t.Fatalf("err = %v, want ErrDigestMismatch", err)
	}
	left, _ := os.ReadDir(cache)
	if len(left) != 0 {
		t.Fatalf("a mismatching download was kept: %v", left)
	}
}

func TestFetchLimitsAndRedirects(t *testing.T) {
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("x")) }))
	defer other.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/big.tgz":
			_, _ = w.Write([]byte(strings.Repeat("x", 2048)))
		case "/away.tgz":
			http.Redirect(w, r, other.URL+"/x.tgz", http.StatusFound)
		case "/missing.tgz":
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	f := artifact.NewFetcher(t.TempDir(), 1024)
	if _, err := f.Fetch(context.Background(), contracts.Artifact{Type: "tarball", Ref: srv.URL + "/big.tgz", SHA256: testkit.SHA}); !errors.Is(err, artifact.ErrTooLarge) {
		t.Fatalf("big: %v, want ErrTooLarge", err)
	}
	if _, err := f.Fetch(context.Background(), contracts.Artifact{Type: "tarball", Ref: srv.URL + "/away.tgz", SHA256: testkit.SHA}); err == nil || !strings.Contains(err.Error(), "another host") {
		t.Fatalf("redirect to another host: %v", err)
	}
	if _, err := f.Fetch(context.Background(), contracts.Artifact{Type: "tarball", Ref: srv.URL + "/missing.tgz", SHA256: testkit.SHA}); err == nil {
		t.Fatal("404 was accepted")
	}
}
