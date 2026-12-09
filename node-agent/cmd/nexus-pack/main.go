// Command nexus-pack builds the demo services' release tarballs and the catalog that names them
// (C14), and serves them to the sandbox nodes in Compose.
//
//	nexus-pack build --src demo/services --out <dir> [--schema <CatalogEntry.schema.json>] [--write-catalog | --check]
//	nexus-pack serve --dir <dir> [--addr :8090]
//
// build writes every tarball and catalog.json to --out. --write-catalog also writes
// <src>/catalog.json; --check fails when <src>/catalog.json differs from what the sources give,
// so the served artifacts always match the sha256 values the catalog promises.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"syscall"
	"time"

	"nexus.local/node-agent/internal/pack"
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: nexus-pack build|serve [flags]")
		return 2
	}
	var err error
	switch args[0] {
	case "build":
		err = build(args[1:], stdout, stderr)
	case "serve":
		err = serve(args[1:], stderr)
	default:
		fmt.Fprintln(stderr, "usage: nexus-pack build|serve [flags]")
		return 2
	}
	if err != nil {
		fmt.Fprintln(stderr, "nexus-pack:", err)
		return 1
	}
	return 0
}

func build(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("build", flag.ContinueOnError)
	fs.SetOutput(stderr)
	src := fs.String("src", "demo/services", "folder with services.json and the service sources")
	out := fs.String("out", "", "folder to write the tarballs and catalog.json to")
	schema := fs.String("schema", "", "CatalogEntry JSON Schema (default: <src>/../../packages/contracts/schemas/CatalogEntry.schema.json)")
	write := fs.Bool("write-catalog", false, "also write <src>/catalog.json")
	check := fs.Bool("check", false, "fail when <src>/catalog.json is out of date")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *out == "" {
		return errors.New("--out is required")
	}
	if *write && *check {
		return errors.New("use --write-catalog or --check, not both")
	}
	if *schema == "" {
		*schema = filepath.Join(*src, "..", "..", "packages", "contracts", "schemas", "CatalogEntry.schema.json")
	}
	source, err := pack.LoadSource(filepath.Join(*src, "services.json"))
	if err != nil {
		return err
	}
	arts, entries, err := pack.Build(*src, source)
	if err != nil {
		return err
	}
	sch, err := pack.LoadSchema(*schema)
	if err != nil {
		return fmt.Errorf("catalog schema: %w", err)
	}
	for _, e := range entries {
		b, err := json.Marshal(e)
		if err != nil {
			return err
		}
		if problems := sch.ValidateJSON(b); len(problems) > 0 {
			return fmt.Errorf("catalog entry %s does not match CatalogEntry: %v", e.Name, problems)
		}
	}
	catalog, err := pack.MarshalCatalog(entries)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(*out, 0o755); err != nil {
		return err
	}
	for _, a := range arts {
		if err := os.WriteFile(filepath.Join(*out, a.File), a.Bytes, 0o644); err != nil {
			return err
		}
		fmt.Fprintf(stdout, "%s  %s  %d bytes\n", a.SHA256, a.File, len(a.Bytes))
	}
	if err := os.WriteFile(filepath.Join(*out, "catalog.json"), catalog, 0o644); err != nil {
		return err
	}
	committed := filepath.Join(*src, "catalog.json")
	switch {
	case *write:
		if err := os.WriteFile(committed, catalog, 0o644); err != nil {
			return err
		}
		fmt.Fprintln(stdout, "wrote", committed)
	case *check:
		old, err := os.ReadFile(committed)
		if err != nil {
			return err
		}
		if !bytes.Equal(old, catalog) {
			return fmt.Errorf("%s is out of date: run nexus-pack build --write-catalog", committed)
		}
		fmt.Fprintln(stdout, committed, "matches the sources")
	}
	return nil
}

// allowedFiles reads catalog.json in dir and returns the artifact file names it lists.
func allowedFiles(dir string) (map[string]bool, error) {
	b, err := os.ReadFile(filepath.Join(dir, "catalog.json"))
	if err != nil {
		return nil, err
	}
	var entries []pack.CatalogEntry
	if err := json.Unmarshal(b, &entries); err != nil {
		return nil, fmt.Errorf("catalog.json: %w", err)
	}
	files := map[string]bool{}
	for _, e := range entries {
		for _, v := range e.Versions {
			files[path.Base(v.Artifact.Ref)] = true
		}
	}
	return files, nil
}

// Handler serves exactly the files catalog.json lists, plus GET /healthz.
func Handler(dir string, files map[string]bool) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "ok\n")
	})
	mux.HandleFunc("GET /{file}", func(w http.ResponseWriter, r *http.Request) {
		name := r.PathValue("file")
		if !files[name] {
			http.NotFound(w, r)
			return
		}
		f, err := os.Open(filepath.Join(dir, name))
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer f.Close()
		fi, err := f.Stat()
		if err != nil {
			http.Error(w, "unavailable", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/gzip")
		w.Header().Set("Cache-Control", "no-cache")
		http.ServeContent(w, r, name, fi.ModTime(), f)
	})
	return mux
}

func serve(args []string, stderr io.Writer) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(stderr)
	dir := fs.String("dir", "/srv/artifacts", "folder with the tarballs and catalog.json")
	addr := fs.String("addr", ":8090", "listen address")
	if err := fs.Parse(args); err != nil {
		return err
	}
	files, err := allowedFiles(*dir)
	if err != nil {
		return err
	}
	for f := range files {
		if _, err := os.Stat(filepath.Join(*dir, f)); err != nil {
			return fmt.Errorf("catalog lists %s, which is missing: %w", f, err)
		}
	}
	srv := &http.Server{Addr: *addr, Handler: Handler(*dir, files), ReadHeaderTimeout: 10 * time.Second,
		WriteTimeout: 5 * time.Minute, IdleTimeout: time.Minute}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	fmt.Fprintf(stderr, "serving %d artifacts on %s\n", len(files), *addr)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
