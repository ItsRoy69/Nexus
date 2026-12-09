package spool_test

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/spool"
)

func TestSpoolNumbersPersistsAndAcks(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	dir := t.TempDir()
	s, err := spool.Open(dir, clock)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Begin("job_a", []byte(`{"job":{}}`)); err != nil {
		t.Fatal(err)
	}
	for _, typ := range []string{"accepted", "started", "log"} {
		if _, err := s.Append("job_a", contracts.NodeEvent{Type: typ}); err != nil {
			t.Fatal(err)
		}
	}
	p := s.Pending(200)
	if len(p) != 1 || len(p[0].Events) != 3 || p[0].Events[0].Seq != 1 || p[0].Events[2].Seq != 3 || p[0].Events[0].At == "" {
		t.Fatalf("pending %+v", p)
	}
	if err := s.Ack("job_a", 2); err != nil {
		t.Fatal(err)
	}
	// After a restart only the unconfirmed event is pending, and numbering continues.
	s2, err := spool.Open(dir, clock)
	if err != nil {
		t.Fatal(err)
	}
	p = s2.Pending(200)
	if len(p) != 1 || len(p[0].Events) != 1 || p[0].Events[0].Seq != 3 {
		t.Fatalf("pending after restart %+v", p)
	}
	ev, err := s2.Append("job_a", contracts.NodeEvent{Type: "succeeded"})
	if err != nil || ev.Seq != 4 {
		t.Fatalf("append after restart: %+v %v", ev, err)
	}
	if _, err := s2.Append("job_a", contracts.NodeEvent{Type: "log"}); err == nil {
		t.Fatal("an event after the final one was accepted")
	}
	if got := s2.Pending(1); len(got[0].Events) != 1 || got[0].Events[0].Seq != 3 {
		t.Fatalf("Pending(1) = %+v", got)
	}
}

func TestSpoolInterruptedAndPrune(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	dir := t.TempDir()
	s, err := spool.Open(dir, clock)
	if err != nil {
		t.Fatal(err)
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(s.Begin("job_run", []byte(`{"job":{"jobId":"job_run"}}`)))
	_, err = s.Append("job_run", contracts.NodeEvent{Type: "accepted"})
	must(err)
	must(s.Begin("job_done", []byte(`{}`)))
	_, err = s.Append("job_done", contracts.NodeEvent{Type: "succeeded"})
	must(err)
	must(s.Begin("job_refused", nil))
	_, err = s.Append("job_refused", contracts.NodeEvent{Type: "rejected", ErrorCode: "NOT_ALLOWED"})
	must(err)
	if err := s.Begin("../escape", nil); err == nil {
		t.Fatal("a job ID with a path was accepted")
	}
	list, err := s.Interrupted()
	must(err)
	if len(list) != 1 || list[0].JobID != "job_run" || string(list[0].RawJob) != `{"job":{"jobId":"job_run"}}` {
		t.Fatalf("interrupted %+v", list)
	}
	// Only finished and confirmed jobs are pruned.
	must(s.Ack("job_done", 1))
	now = now.Add(48 * time.Hour)
	n, err := s.Prune(24 * time.Hour)
	must(err)
	if n != 1 || s.Has("job_done") || !s.Has("job_refused") || !s.Has("job_run") {
		t.Fatalf("pruned %d; has done=%v refused=%v run=%v", n, s.Has("job_done"), s.Has("job_refused"), s.Has("job_run"))
	}
}

func TestSpoolTornAndCorruptFiles(t *testing.T) {
	dir := t.TempDir()
	s, err := spool.Open(dir, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Begin("job_a", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Append("job_a", contracts.NodeEvent{Type: "accepted"}); err != nil {
		t.Fatal(err)
	}
	events := filepath.Join(dir, "job_a", "events.jsonl")
	f, err := os.OpenFile(events, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"seq":2,"type":"star`)
	_ = f.Close()
	s2, err := spool.Open(dir, time.Now)
	if err != nil {
		t.Fatalf("a torn last line must be ignored: %v", err)
	}
	if p := s2.Pending(10); len(p[0].Events) != 1 {
		t.Fatalf("pending %+v", p)
	}
	if err := os.WriteFile(events, []byte("garbage\n{\"seq\":2,\"type\":\"started\",\"at\":\"x\"}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := spool.Open(dir, time.Now); err == nil {
		t.Fatal("a corrupt event in the middle was accepted")
	}
}

func TestDropStopsSendingAJob(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	dir := t.TempDir()
	s, err := spool.Open(dir, clock)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"job_gone", "job_kept"} {
		if err := s.Begin(id, []byte(`{"job":{}}`)); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Append(id, contracts.NodeEvent{Type: "accepted"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Drop("job_gone"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Append("job_gone", contracts.NodeEvent{Type: "succeeded"}); err != nil {
		t.Fatal(err)
	}
	if p := s.Pending(200); len(p) != 1 || p[0].JobID != "job_kept" || !s.Dropped("job_gone") || s.Dropped("job_kept") {
		t.Fatalf("pending after drop: %+v", p)
	}
	s2, err := spool.Open(dir, clock)
	if err != nil {
		t.Fatal(err)
	}
	if p := s2.Pending(200); len(p) != 1 || p[0].JobID != "job_kept" || !s2.Dropped("job_gone") {
		t.Fatalf("pending after restart: %+v", p)
	}
	now = now.Add(48 * time.Hour)
	if n, err := s2.Prune(24 * time.Hour); err != nil || n != 1 || s2.Has("job_gone") {
		t.Fatalf("prune: %d %v", n, err)
	}
}

func TestTornLastEventIsCutOff(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	dir := t.TempDir()
	s, err := spool.Open(dir, clock)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Begin("job_t", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Append("job_t", contracts.NodeEvent{Type: "accepted"}); err != nil {
		t.Fatal(err)
	}
	// The agent died in the middle of writing the next event.
	f, err := os.OpenFile(filepath.Join(dir, "job_t", "events.jsonl"), os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(`{"seq":2,"type":"star`); err != nil {
		t.Fatal(err)
	}
	f.Close()
	s2, err := spool.Open(dir, clock)
	if err != nil {
		t.Fatal(err)
	}
	if ev, err := s2.Append("job_t", contracts.NodeEvent{Type: "started"}); err != nil || ev.Seq != 2 {
		t.Fatalf("append after a torn write: %+v %v", ev, err)
	}
	s3, err := spool.Open(dir, clock)
	if err != nil {
		t.Fatalf("the spool did not open after a torn write was followed by an append: %v", err)
	}
	if p := s3.Pending(200); len(p) != 1 || len(p[0].Events) != 2 || p[0].Events[1].Type != "started" {
		t.Fatalf("pending %+v", p)
	}
}
