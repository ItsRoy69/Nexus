package pack_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nexus.local/node-agent/internal/artifact"
	"nexus.local/node-agent/internal/pack"
)

const (
	demoDir    = "../../../demo/services"
	schemaFile = "../../../packages/contracts/schemas/CatalogEntry.schema.json"
)

var mtime = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

func write(t *testing.T, p, body string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
}

func TestTarballIsDeterministic(t *testing.T) {
	a, b := t.TempDir(), t.TempDir()
	write(t, filepath.Join(a, "server.js"), "console.log(1)\n", 0o644)
	write(t, filepath.Join(a, "bin/run"), "#!/bin/sh\n", 0o755)
	write(t, filepath.Join(a, ".env"), "SECRET=x\n", 0o600)
	write(t, filepath.Join(a, "node_modules/x/index.js"), "x\n", 0o644)
	// The same tree written in another order, with other mtimes and non-exec permission bits.
	write(t, filepath.Join(b, "bin/run"), "#!/bin/sh\n", 0o700)
	write(t, filepath.Join(b, "server.js"), "console.log(1)\r\n", 0o600)
	if err := os.Chtimes(filepath.Join(b, "server.js"), time.Now(), time.Now().Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	extra := map[string][]byte{"release.json": []byte("{}\n")}
	ta, err := pack.Tarball(a, extra, mtime)
	if err != nil {
		t.Fatal(err)
	}
	tb, err := pack.Tarball(b, extra, mtime)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(ta, tb) {
		t.Fatal("the same tree gave different bytes")
	}
	gz, err := gzip.NewReader(bytes.NewReader(ta))
	if err != nil {
		t.Fatal(err)
	}
	if gz.Name != "" || !gz.ModTime.IsZero() {
		t.Fatalf("gzip header has name %q, mtime %v", gz.Name, gz.ModTime)
	}
	tr := tar.NewReader(gz)
	var names []string
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		names = append(names, h.Name)
		if h.Uid != 0 || h.Gid != 0 || h.Uname != "" || h.Gname != "" || !h.ModTime.Equal(mtime) {
			t.Errorf("%s: owner %d:%d %q:%q mtime %v", h.Name, h.Uid, h.Gid, h.Uname, h.Gname, h.ModTime)
		}
		want := int64(0o644)
		if h.Name == "bin/run" || h.Typeflag == tar.TypeDir {
			want = 0o755
		}
		if h.Mode != want {
			t.Errorf("%s: mode %o, want %o", h.Name, h.Mode, want)
		}
	}
	if got := strings.Join(names, ","); got != "bin/,bin/run,release.json,server.js" {
		t.Fatalf("entries %s (hidden files and node_modules must be left out, the rest sorted)", got)
	}
}

func TestTarballRefusesLinks(t *testing.T) {
	d := t.TempDir()
	write(t, filepath.Join(d, "app.py"), "print(1)\n", 0o644)
	if err := os.Symlink("/etc/passwd", filepath.Join(d, "passwd")); err != nil {
		t.Fatal(err)
	}
	if _, err := pack.Tarball(d, nil, mtime); err == nil {
		t.Fatal("packed a symlink")
	}
}

func TestDemoCatalogMatchesTheSources(t *testing.T) {
	src, err := pack.LoadSource(filepath.Join(demoDir, "services.json"))
	if err != nil {
		t.Fatal(err)
	}
	arts, entries, err := pack.Build(demoDir, src)
	if err != nil {
		t.Fatal(err)
	}
	got, err := pack.MarshalCatalog(entries)
	if err != nil {
		t.Fatal(err)
	}
	committed, err := os.ReadFile(filepath.Join(demoDir, "catalog.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, committed) {
		t.Fatal("demo/services/catalog.json is out of date: run nexus-pack build --write-catalog")
	}
	sch, err := pack.LoadSchema(schemaFile)
	if err != nil {
		t.Fatal(err)
	}
	byFile := map[string]pack.Artifact{}
	for _, a := range arts {
		byFile[a.File] = a
	}
	for _, e := range entries {
		b, _ := json.Marshal(e)
		if problems := sch.ValidateJSON(b); len(problems) > 0 {
			t.Errorf("%s: %v", e.Name, problems)
		}
		for _, v := range e.Versions {
			a, ok := byFile[path.Base(v.Artifact.Ref)]
			if !ok || a.SHA256 != v.Artifact.SHA256 || v.Artifact.Ref != src.ArtifactBase+a.File {
				t.Errorf("%s %s: catalog says %s %s", e.Name, v.Version, v.Artifact.Ref, v.Artifact.SHA256)
			}
		}
	}
	// Every artifact unpacks under the node's own archive rules and carries its release.json.
	for _, a := range arts {
		dir := t.TempDir()
		tgz := filepath.Join(dir, a.File)
		write(t, tgz, string(a.Bytes), 0o644)
		dest := filepath.Join(dir, "release")
		if err := artifact.Extract(context.Background(), tgz, dest, artifact.DefaultLimits()); err != nil {
			t.Fatalf("%s: %v", a.File, err)
		}
		var rel map[string]any
		b, err := os.ReadFile(filepath.Join(dest, "release.json"))
		if err != nil || json.Unmarshal(b, &rel) != nil || rel["service"] == nil || rel["version"] == nil {
			t.Fatalf("%s: release.json %s %v", a.File, b, err)
		}
	}
	if len(arts) != 5 {
		t.Fatalf("%d artifacts, want checkout 2.2, 2.3, 2.4, payments 1.8 and regression 4.2", len(arts))
	}
}

func TestSchemaRefusesBadEntries(t *testing.T) {
	sch, err := pack.LoadSchema(schemaFile)
	if err != nil {
		t.Fatal(err)
	}
	good := `{"name":"checkout","kind":"service","runtime":{"type":"node","manager":"supervised"},"port":8080,"healthPath":"/healthz",
	"environments":["staging"],"tier":"critical","dependencies":[],"configurationItems":[],
	"versions":[{"version":"2.3","artifact":{"type":"tarball","ref":"http://artifacts:8090/checkout-2.3.tgz","sha256":"` + strings.Repeat("a", 64) + `"}}]}`
	if p := sch.ValidateJSON([]byte(good)); len(p) > 0 {
		t.Fatalf("a good entry was refused: %v", p)
	}
	for name, bad := range map[string]string{
		"missing name":         strings.Replace(good, `"name":"checkout",`, "", 1),
		"unknown kind":         strings.Replace(good, `"kind":"service"`, `"kind":"lambda"`, 1),
		"extra runtime field":  strings.Replace(good, `"manager":"supervised"`, `"manager":"supervised","shell":"bash -c"`, 1),
		"short sha256":         strings.Replace(good, strings.Repeat("a", 64), "abc", 1),
		"unknown runtime type": strings.Replace(good, `"type":"node"`, `"type":"cobol"`, 1),
	} {
		if p := sch.ValidateJSON([]byte(bad)); len(p) == 0 {
			t.Errorf("%s: accepted", name)
		}
	}
}
