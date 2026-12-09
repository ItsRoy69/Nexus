package replay_test

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"nexus.local/node-agent/internal/replay"
)

func TestAddPersistsAndPrunes(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	path := filepath.Join(t.TempDir(), "replay.json")
	s, err := replay.Open(path, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	if fresh, err := s.Add("job_a", now.Add(time.Hour)); err != nil || !fresh {
		t.Fatalf("first add: fresh=%v err=%v", fresh, err)
	}
	if fresh, _ := s.Add("job_a", now.Add(time.Hour)); fresh {
		t.Fatal("second add was fresh")
	}
	if _, err := s.Add("job_b", now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(path)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("replay file mode: %v %v", fi, err)
	}
	// After a restart two minutes later, job_a is still known and job_b has been pruned.
	later := now.Add(2 * time.Minute)
	s2, err := replay.Open(path, func() time.Time { return later })
	if err != nil {
		t.Fatal(err)
	}
	if !s2.Seen("job_a") {
		t.Fatal("job_a forgotten after restart")
	}
	if fresh, _ := s2.Add("job_c", later.Add(time.Hour)); !fresh {
		t.Fatal("job_c should be fresh")
	}
	if s2.Seen("job_b") {
		t.Fatal("expired job_b should have been pruned")
	}
}

func TestCorruptStoreIsAnError(t *testing.T) {
	path := filepath.Join(t.TempDir(), "replay.json")
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := replay.Open(path, time.Now); err == nil {
		t.Fatal("a corrupt replay store must not be treated as empty")
	}
}
