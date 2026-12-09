// Package artifact fetches release tarballs from allowed sources, verifies their sha256 before
// anything uses them, and unpacks them safely.
package artifact

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"nexus.local/contracts"
)

// ErrDigestMismatch means the bytes received are not the artifact the plan named (permanent).
var ErrDigestMismatch = errors.New("artifact digest does not match the plan")

// ErrTooLarge means the artifact is larger than the node accepts.
var ErrTooLarge = errors.New("artifact is larger than the node accepts")

// Fetcher downloads tarballs into a content-addressed cache.
type Fetcher struct {
	HTTP     *http.Client
	CacheDir string
	MaxBytes int64
}

// Result describes a fetched artifact.
type Result struct {
	Path   string
	Bytes  int64
	Digest string // "sha256:<hex>"
	Cached bool
}

// NewFetcher returns a fetcher that follows redirects only to the same scheme and host, so an
// allowed source can't hand the node an artifact from somewhere else.
func NewFetcher(cacheDir string, maxBytes int64) *Fetcher {
	return &Fetcher{
		CacheDir: cacheDir,
		MaxBytes: maxBytes,
		HTTP: &http.Client{
			Transport: &http.Transport{
				Proxy:                 http.ProxyFromEnvironment,
				TLSHandshakeTimeout:   10 * time.Second,
				ResponseHeaderTimeout: 30 * time.Second,
			},
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				if len(via) >= 3 {
					return errors.New("too many redirects")
				}
				first := via[0].URL
				if req.URL.Scheme != first.Scheme || req.URL.Host != first.Host {
					return errors.New("redirect to another host refused")
				}
				return nil
			},
		},
	}
}

// Fetch returns the verified tarball, downloading it unless a verified copy is cached.
func (f *Fetcher) Fetch(ctx context.Context, a contracts.Artifact) (Result, error) {
	if a.Type != "tarball" {
		return Result{}, fmt.Errorf("fetch: %s artifacts are pulled by the container manager", a.Type)
	}
	if err := os.MkdirAll(f.CacheDir, 0o700); err != nil {
		return Result{}, fmt.Errorf("fetch: %w", err)
	}
	final := filepath.Join(f.CacheDir, a.SHA256+".tgz")
	if n, digest, err := hashFile(final); err == nil {
		if digest == a.SHA256 {
			return Result{Path: final, Bytes: n, Digest: "sha256:" + digest, Cached: true}, nil
		}
		_ = os.Remove(final) // a corrupt cache entry is replaced, never used
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.Ref, nil)
	if err != nil {
		return Result{}, fmt.Errorf("fetch: %w", err)
	}
	resp, err := f.HTTP.Do(req)
	if err != nil {
		return Result{}, fmt.Errorf("fetch: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Result{}, fmt.Errorf("fetch: source answered %d", resp.StatusCode)
	}
	if resp.ContentLength > f.MaxBytes {
		return Result{}, ErrTooLarge
	}
	tmp, err := os.CreateTemp(f.CacheDir, ".download-*")
	if err != nil {
		return Result{}, fmt.Errorf("fetch: %w", err)
	}
	defer os.Remove(tmp.Name())
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, h), io.LimitReader(resp.Body, f.MaxBytes+1))
	if err != nil {
		_ = tmp.Close()
		return Result{}, fmt.Errorf("fetch: %w", err)
	}
	if n > f.MaxBytes {
		_ = tmp.Close()
		return Result{}, ErrTooLarge
	}
	digest := hex.EncodeToString(h.Sum(nil))
	if digest != a.SHA256 {
		_ = tmp.Close()
		return Result{}, ErrDigestMismatch
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return Result{}, fmt.Errorf("fetch: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return Result{}, fmt.Errorf("fetch: %w", err)
	}
	if err := os.Rename(tmp.Name(), final); err != nil {
		return Result{}, fmt.Errorf("fetch: %w", err)
	}
	return Result{Path: final, Bytes: n, Digest: "sha256:" + digest}, nil
}

// HashFile returns a file's size and lowercase hex sha256.
func HashFile(path string) (int64, string, error) { return hashFile(path) }

func hashFile(path string) (int64, string, error) {
	fh, err := os.Open(path)
	if err != nil {
		return 0, "", err
	}
	defer fh.Close()
	h := sha256.New()
	n, err := io.Copy(h, fh)
	if err != nil {
		return 0, "", err
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}
