// Package state lays out the agent's state directory (NEXUS_STATE_DIR) and writes files in it
// atomically. The directory holds the node's private key, so it must be mode 0700.
package state

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

// Paths is the layout of the state directory.
type Paths struct{ Root string }

func (p Paths) Key() string       { return filepath.Join(p.Root, "node.key") }
func (p Paths) Cert() string      { return filepath.Join(p.Root, "node.crt") }
func (p Paths) CA() string        { return filepath.Join(p.Root, "ca.crt") }
func (p Paths) Enrolment() string { return filepath.Join(p.Root, "enrolment.json") }
func (p Paths) Replay() string    { return filepath.Join(p.Root, "replay.json") }
func (p Paths) Spool() string     { return filepath.Join(p.Root, "spool") }
func (p Paths) Releases() string  { return filepath.Join(p.Root, "releases") }
func (p Paths) Cache() string     { return filepath.Join(p.Root, "cache") }
func (p Paths) Instances() string { return filepath.Join(p.Root, "instances.json") }
func (p Paths) Routes() string    { return filepath.Join(p.Root, "routes.json") }
func (p Paths) Logs() string      { return filepath.Join(p.Root, "logs") }
func (p Paths) Env() string       { return filepath.Join(p.Root, "env") }
func (p Paths) Revoked() string   { return filepath.Join(p.Root, "revoked") }

// Ensure creates the state directory and its subdirectories with mode 0700 and refuses a root
// directory that other users can read or write (fail closed: it holds the node's private key).
func (p Paths) Ensure() error {
	if p.Root == "" {
		return errors.New("state directory is not set")
	}
	if err := os.MkdirAll(p.Root, 0o700); err != nil {
		return fmt.Errorf("create state directory: %w", err)
	}
	if err := CheckPrivateDir(p.Root); err != nil {
		return err
	}
	for _, d := range []string{p.Spool(), p.Releases(), p.Cache(), p.Logs(), p.Env()} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return fmt.Errorf("create %s: %w", d, err)
		}
	}
	return nil
}

// CheckPrivateDir fails when dir is not a directory or grants group or other permissions.
func CheckPrivateDir(dir string) error {
	fi, err := os.Stat(dir)
	if err != nil {
		return fmt.Errorf("state directory: %w", err)
	}
	if !fi.IsDir() {
		return fmt.Errorf("state directory %s is not a directory", dir)
	}
	if fi.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("state directory %s has mode %04o; it must be 0700", dir, fi.Mode().Perm())
	}
	return nil
}

// CheckPrivateFile fails when path grants group or other permissions.
func CheckPrivateFile(path string) error {
	fi, err := os.Stat(path)
	if err != nil {
		return err
	}
	if fi.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("%s has mode %04o; it must be 0600", path, fi.Mode().Perm())
	}
	return nil
}

// WriteFileAtomic writes data through a temporary file in the same directory, syncs it, and
// renames it over path, so readers see the old or the new content and never a partial file.
func WriteFileAtomic(path string, data []byte, perm fs.FileMode) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return fmt.Errorf("write %s: %w", path, err)
	}
	name := tmp.Name()
	cleanup := func() { _ = os.Remove(name) }
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		cleanup()
		return fmt.Errorf("write %s: %w", path, err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		cleanup()
		return fmt.Errorf("write %s: %w", path, err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		cleanup()
		return fmt.Errorf("write %s: %w", path, err)
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return fmt.Errorf("write %s: %w", path, err)
	}
	if err := os.Rename(name, path); err != nil {
		cleanup()
		return fmt.Errorf("write %s: %w", path, err)
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}
