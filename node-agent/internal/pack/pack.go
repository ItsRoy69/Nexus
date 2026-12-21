// Package pack builds the demo services' release tarballs deterministically (sorted entries, fixed
// mtimes, owner 0:0, gzip without a name or timestamp) and the service catalog that names them by
// their real sha256 (C14). The same sources always give the same bytes.
package pack

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"nexus.local/contracts"
)

// Source is demo/services/services.json: what to build and how the catalog describes it.
type Source struct {
	ArtifactBase string          `json:"artifactBase"` // e.g. http://artifacts:8090/
	ReleaseMTime string          `json:"releaseMtime"` // the fixed mtime of every tar entry
	Services     []SourceService `json:"services"`
}

// SourceService is one catalog entry plus the folder its releases are built from.
type SourceService struct {
	Name               string                `json:"name"`
	Kind               string                `json:"kind"`
	DisplayName        string                `json:"displayName,omitempty"`
	Runtime            contracts.RuntimeSpec `json:"runtime"`
	Port               *int                  `json:"port,omitempty"`
	HealthPath         string                `json:"healthPath"`
	Environments       []string              `json:"environments"`
	Tier               string                `json:"tier"`
	Dependencies       []string              `json:"dependencies"`
	ConfigurationItems []string              `json:"configurationItems"`
	Source             string                `json:"source"`
	Versions           []SourceVersion       `json:"versions"`
}

// SourceVersion is one release; Release adds fields to the release's release.json (for example
// the fault checkout 2.4 needs).
type SourceVersion struct {
	Version    string         `json:"version"`
	ReleasedAt string         `json:"releasedAt,omitempty"`
	Release    map[string]any `json:"release,omitempty"`
}

// CatalogEntry mirrors the CatalogEntry contract (packages/contracts/src/settings.ts), which has no
// generated Go type; Validate checks the output against its JSON Schema.
type CatalogEntry struct {
	Name               string                `json:"name"`
	Kind               string                `json:"kind"`
	DisplayName        string                `json:"displayName,omitempty"`
	Runtime            contracts.RuntimeSpec `json:"runtime"`
	Port               *int                  `json:"port,omitempty"`
	HealthPath         string                `json:"healthPath"`
	Environments       []string              `json:"environments"`
	Tier               string                `json:"tier"`
	Dependencies       []string              `json:"dependencies"`
	ConfigurationItems []string              `json:"configurationItems"`
	Versions           []ServiceVersion      `json:"versions"`
}

// ServiceVersion mirrors the ServiceVersion contract.
type ServiceVersion struct {
	Version    string             `json:"version"`
	Artifact   contracts.Artifact `json:"artifact"`
	ReleasedAt string             `json:"releasedAt,omitempty"`
}

// Artifact is one built tarball.
type Artifact struct {
	File   string
	Bytes  []byte
	SHA256 string
}

var safeName = regexp.MustCompile(`^[a-z][a-z0-9-]{1,39}$`)
var safeVersion = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$`)

// LoadSource reads services.json.
func LoadSource(file string) (Source, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return Source{}, err
	}
	var s Source
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&s); err != nil {
		return Source{}, fmt.Errorf("%s: %w", file, err)
	}
	if !strings.HasSuffix(s.ArtifactBase, "/") || !(strings.HasPrefix(s.ArtifactBase, "http://") || strings.HasPrefix(s.ArtifactBase, "https://")) {
		return Source{}, errors.New("artifactBase must be an http(s) URL ending in /")
	}
	if _, err := time.Parse(time.RFC3339, s.ReleaseMTime); err != nil {
		return Source{}, fmt.Errorf("releaseMtime: %w", err)
	}
	return s, nil
}

// Build makes every artifact and the catalog. srcDir holds each service's source folder.
func Build(srcDir string, s Source) ([]Artifact, []CatalogEntry, error) {
	mtime, _ := time.Parse(time.RFC3339, s.ReleaseMTime)
	var arts []Artifact
	entries := make([]CatalogEntry, 0, len(s.Services))
	for _, svc := range s.Services {
		if !safeName.MatchString(svc.Name) || !safeName.MatchString(svc.Source) {
			return nil, nil, fmt.Errorf("service %q: name and source must be simple names", svc.Name)
		}
		e := CatalogEntry{Name: svc.Name, Kind: svc.Kind, DisplayName: svc.DisplayName, Runtime: svc.Runtime, Port: svc.Port,
			HealthPath: svc.HealthPath, Environments: svc.Environments, Tier: svc.Tier, Dependencies: svc.Dependencies,
			ConfigurationItems: svc.ConfigurationItems, Versions: []ServiceVersion{}}
		for _, v := range svc.Versions {
			if !safeVersion.MatchString(v.Version) {
				return nil, nil, fmt.Errorf("%s: version %q is not valid", svc.Name, v.Version)
			}
			rel := map[string]any{}
			for k, val := range v.Release {
				rel[k] = val
			}
			rel["service"], rel["version"] = svc.Name, v.Version
			relJSON, err := json.MarshalIndent(rel, "", "  ")
			if err != nil {
				return nil, nil, err
			}
			data, err := Tarball(filepath.Join(srcDir, svc.Source), map[string][]byte{"release.json": append(relJSON, '\n')}, mtime)
			if err != nil {
				return nil, nil, fmt.Errorf("%s %s: %w", svc.Name, v.Version, err)
			}
			sum := sha256.Sum256(data)
			a := Artifact{File: svc.Name + "-" + v.Version + ".tgz", Bytes: data, SHA256: hex.EncodeToString(sum[:])}
			arts = append(arts, a)
			e.Versions = append(e.Versions, ServiceVersion{Version: v.Version, ReleasedAt: v.ReleasedAt,
				Artifact: contracts.Artifact{Type: "tarball", Ref: s.ArtifactBase + a.File, SHA256: a.SHA256}})
		}
		entries = append(entries, e)
	}
	return arts, entries, nil
}

// MarshalCatalog renders the catalog as stable, indented JSON.
func MarshalCatalog(entries []CatalogEntry) ([]byte, error) {
	b, err := json.MarshalIndent(entries, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}

type entry struct {
	data []byte
	mode int64
	dir  bool
}

// Tarball packs a folder (plus extra files) as a gzipped USTAR archive whose bytes depend only
// on the names, contents and executable bits: entries are sorted, owned by 0:0 with no names,
// stamped with mtime, and the gzip header has no name or timestamp. Symlinks, special files and
// hidden files are refused or skipped.
func Tarball(dir string, extra map[string][]byte, mtime time.Time) ([]byte, error) {
	files := map[string]entry{}
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		name := filepath.ToSlash(rel)
		if strings.HasPrefix(d.Name(), ".") || d.Name() == "node_modules" || d.Name() == "__pycache__" {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		switch {
		case fi.IsDir():
			files[name+"/"] = entry{dir: true, mode: 0o755}
		case fi.Mode().IsRegular():
			b, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			b = bytes.ReplaceAll(b, []byte("\r\n"), []byte("\n"))
			mode := int64(0o644)
			if strings.HasPrefix(name, "bin/") || strings.HasSuffix(name, ".sh") {
				mode = 0o755
			}
			files[name] = entry{data: b, mode: mode}
		default:
			return fmt.Errorf("%s: only regular files and folders can be packed", name)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	for name, b := range extra {
		if strings.Contains(name, "..") || strings.HasPrefix(name, "/") {
			return nil, fmt.Errorf("extra file %q is not a plain relative name", name)
		}
		files[name] = entry{data: b, mode: 0o644}
		for d := path.Dir(name); d != "."; d = path.Dir(d) {
			files[d+"/"] = entry{dir: true, mode: 0o755}
		}
	}
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	sort.Strings(names)

	var buf bytes.Buffer
	gz, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err != nil {
		return nil, err
	}
	tw := tar.NewWriter(gz)
	for _, n := range names {
		e := files[n]
		h := &tar.Header{Name: n, Mode: e.mode, ModTime: mtime.UTC(), Format: tar.FormatUSTAR}
		if e.dir {
			h.Typeflag = tar.TypeDir
		} else {
			h.Typeflag, h.Size = tar.TypeReg, int64(len(e.data))
		}
		if err := tw.WriteHeader(h); err != nil {
			return nil, fmt.Errorf("%s: %w", n, err)
		}
		if !e.dir {
			if _, err := tw.Write(e.data); err != nil {
				return nil, err
			}
		}
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	if err := gz.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
