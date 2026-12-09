package state_test

import (
	"os"
	"path/filepath"
	"testing"

	"nexus.local/node-agent/internal/state"
)

func TestEnsureAndPermissions(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	p := state.Paths{Root: root}
	if err := p.Ensure(); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{root, p.Spool(), p.Cache(), p.Logs(), p.Env()} {
		fi, err := os.Stat(d)
		if err != nil || fi.Mode().Perm() != 0o700 {
			t.Fatalf("%s: %v %v", d, fi, err)
		}
	}
	if err := os.Chmod(root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := p.Ensure(); err == nil {
		t.Fatal("a state folder others can read was accepted")
	}
	f := filepath.Join(t.TempDir(), "k")
	if err := state.WriteFileAtomic(f, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := state.CheckPrivateFile(f); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(f, 0o640); err != nil {
		t.Fatal(err)
	}
	if err := state.CheckPrivateFile(f); err == nil {
		t.Fatal("a key file others can read was accepted")
	}
}
