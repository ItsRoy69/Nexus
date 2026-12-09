package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBuildCheckAndServe(t *testing.T) {
	out := t.TempDir()
	var stdout, stderr bytes.Buffer
	if code := run([]string{"build", "--src", "../../../demo/services", "--out", out, "--check"}, &stdout, &stderr); code != 0 {
		t.Fatalf("build --check: %d %s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "matches the sources") {
		t.Fatalf("stdout %s", stdout.String())
	}
	files, err := allowedFiles(out)
	if err != nil || len(files) != 5 {
		t.Fatalf("allowed files %v %v", files, err)
	}
	// A stray file in the folder is never served.
	if err := os.WriteFile(filepath.Join(out, "secret.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(Handler(out, files))
	defer srv.Close()
	for path, want := range map[string]int{
		"/healthz": 200, "/checkout-2.3.tgz": 200, "/regression-4.2.tgz": 200,
		"/catalog.json": 404, "/secret.txt": 404, "/../catalog.json": 404, "/checkout-9.9.tgz": 404,
	} {
		resp, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != want {
			t.Errorf("GET %s: %d, want %d", path, resp.StatusCode, want)
		}
		if want == 200 && strings.HasSuffix(path, ".tgz") && resp.Header.Get("Content-Type") != "application/gzip" {
			t.Errorf("GET %s: content type %s", path, resp.Header.Get("Content-Type"))
		}
	}
	resp, err := http.Post(srv.URL+"/checkout-2.3.tgz", "application/gzip", strings.NewReader("x"))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("POST: %d", resp.StatusCode)
	}
}

func TestBuildFlags(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if run([]string{"build", "--src", "../../../demo/services"}, &stdout, &stderr) == 0 {
		t.Error("build without --out succeeded")
	}
	if run([]string{"build", "--src", "../../../demo/services", "--out", t.TempDir(), "--check", "--write-catalog"}, &stdout, &stderr) == 0 {
		t.Error("--check with --write-catalog succeeded")
	}
	if run([]string{"nope"}, &stdout, &stderr) != 2 {
		t.Error("unknown subcommand")
	}
}
