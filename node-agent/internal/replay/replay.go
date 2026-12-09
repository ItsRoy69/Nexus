// Package replay remembers which job IDs this node has accepted, on disk, so a job is never run
// twice, even across restarts (C9: REPLAYED). Entries expire after the job's validity window,
// when the expiry check refuses a replay anyway.
package replay

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"
	"time"

	"nexus.local/node-agent/internal/state"
)

type file struct {
	Jobs map[string]string `json:"jobs"` // jobId → expiry, RFC 3339
}

// Store is safe for concurrent use.
type Store struct {
	mu   sync.Mutex
	path string
	now  func() time.Time
	jobs map[string]time.Time
}

// Open loads the store. A corrupt file is an error (fail closed): the node must not forget what it ran.
func Open(path string, now func() time.Time) (*Store, error) {
	s := &Store{path: path, now: now, jobs: map[string]time.Time{}}
	b, err := os.ReadFile(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return s, nil
	case err != nil:
		return nil, fmt.Errorf("read replay store: %w", err)
	}
	var f file
	if err := json.Unmarshal(b, &f); err != nil {
		return nil, fmt.Errorf("replay store %s is corrupt: %w", path, err)
	}
	for id, exp := range f.Jobs {
		t, err := time.Parse(time.RFC3339Nano, exp)
		if err != nil {
			return nil, fmt.Errorf("replay store %s is corrupt: %w", path, err)
		}
		s.jobs[id] = t
	}
	s.pruneLocked()
	return s, nil
}

// Add records jobID until expires. It returns false when the job was already recorded. The record
// is on disk before Add returns true; if it can't be written, Add fails and nothing is recorded.
func (s *Store) Add(jobID string, expires time.Time) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneLocked()
	if _, ok := s.jobs[jobID]; ok {
		return false, nil
	}
	s.jobs[jobID] = expires
	if err := s.saveLocked(); err != nil {
		delete(s.jobs, jobID)
		return false, err
	}
	return true, nil
}

// Seen reports whether jobID is recorded.
func (s *Store) Seen(jobID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.jobs[jobID]
	return ok
}

// Len is the number of live records.
func (s *Store) Len() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.jobs)
}

func (s *Store) pruneLocked() {
	now := s.now()
	for id, exp := range s.jobs {
		if now.After(exp) {
			delete(s.jobs, id)
		}
	}
}

func (s *Store) saveLocked() error {
	f := file{Jobs: make(map[string]string, len(s.jobs))}
	for id, exp := range s.jobs {
		f.Jobs[id] = exp.UTC().Format(time.RFC3339Nano)
	}
	b, err := json.Marshal(f)
	if err != nil {
		return fmt.Errorf("encode replay store: %w", err)
	}
	return state.WriteFileAtomic(s.path, b, 0o600)
}
