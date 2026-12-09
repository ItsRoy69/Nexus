// Package spool keeps every event a node reports for a job on disk until the fleet answers 204,
// so events survive a lost connection or an agent restart and are resent in order (C9). Each job
// has a folder: job.json (the signed job as received), events.jsonl (append-only, synced before
// it is sent) and acked (the highest sequence number the fleet confirmed).
package spool

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/state"
)

var jobIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// IsTerminal reports whether an event type ends a job's stream.
func IsTerminal(t string) bool {
	switch t {
	case "rejected", "succeeded", "failed", "canceled":
		return true
	}
	return false
}

// Pending is the unconfirmed tail of one job's stream.
type Pending struct {
	JobID  string
	Events []contracts.NodeEvent
}

// Interrupted is a job that was accepted but has no final event: the agent stopped mid-step.
type Interrupted struct {
	JobID   string
	RawJob  []byte
	LastSeq int64
}

type jobState struct {
	lastSeq    int64
	acked      int64
	terminal   bool
	finishedAt time.Time
	hasJob     bool
	dropped    bool // the fleet no longer knows the job: its events are kept but never sent
	unacked    []contracts.NodeEvent
}

// Spool is safe for concurrent use.
type Spool struct {
	mu   sync.Mutex
	dir  string
	now  func() time.Time
	jobs map[string]*jobState
	wake chan struct{}
}

// Open loads every job folder under dir.
func Open(dir string, now func() time.Time) (*Spool, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create spool: %w", err)
	}
	s := &Spool{dir: dir, now: now, jobs: map[string]*jobState{}, wake: make(chan struct{}, 1)}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("read spool: %w", err)
	}
	for _, e := range entries {
		if !e.IsDir() || !jobIDPattern.MatchString(e.Name()) {
			continue
		}
		js, err := s.load(e.Name())
		if err != nil {
			return nil, err
		}
		s.jobs[e.Name()] = js
	}
	return s, nil
}

func (s *Spool) load(id string) (*jobState, error) {
	d := filepath.Join(s.dir, id)
	js := &jobState{}
	if _, err := os.Stat(filepath.Join(d, "job.json")); err == nil {
		js.hasJob = true
	}
	if _, err := os.Stat(filepath.Join(d, "dropped")); err == nil {
		js.dropped = true
	}
	if b, err := os.ReadFile(filepath.Join(d, "acked")); err == nil {
		n, err := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
		if err != nil {
			return nil, fmt.Errorf("spool %s: acked is corrupt: %w", id, err)
		}
		js.acked = n
	}
	path := filepath.Join(d, "events.jsonl")
	b, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("spool %s: %w", id, err)
	}
	lines := bytes.Split(b, []byte("\n"))
	good := 0 // bytes up to the end of the last complete line
	for i, line := range lines {
		if len(bytes.TrimSpace(line)) == 0 {
			if i < len(lines)-1 {
				good += len(line) + 1
			}
			continue
		}
		var ev contracts.NodeEvent
		if err := json.Unmarshal(line, &ev); err != nil {
			// A torn last line is an append that never finished; it was never sent. Cut it off so
			// the next append starts on a line of its own.
			if i == len(lines)-1 {
				if err := os.Truncate(path, int64(good)); err != nil {
					return nil, fmt.Errorf("spool %s: repair torn event: %w", id, err)
				}
				break
			}
			return nil, fmt.Errorf("spool %s: events are corrupt: %w", id, err)
		}
		if i < len(lines)-1 {
			good += len(line) + 1
		}
		js.lastSeq = ev.Seq
		if IsTerminal(ev.Type) {
			js.terminal = true
			if t, err := time.Parse(time.RFC3339Nano, ev.At); err == nil {
				js.finishedAt = t
			}
		}
		if ev.Seq > js.acked {
			js.unacked = append(js.unacked, ev)
		}
	}
	if js.dropped {
		js.unacked, js.acked = nil, js.lastSeq
	}
	return js, nil
}

// Begin opens a job's stream, keeping the signed job (when there is one) so an interrupted step
// can be re-verified and finished after a restart.
func (s *Spool) Begin(jobID string, rawJob []byte) error {
	if !jobIDPattern.MatchString(jobID) {
		return fmt.Errorf("spool: bad job ID")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	d := filepath.Join(s.dir, jobID)
	if err := os.MkdirAll(d, 0o700); err != nil {
		return fmt.Errorf("spool %s: %w", jobID, err)
	}
	js, ok := s.jobs[jobID]
	if !ok {
		js = &jobState{}
		s.jobs[jobID] = js
	}
	if rawJob != nil && !js.hasJob {
		if err := state.WriteFileAtomic(filepath.Join(d, "job.json"), rawJob, 0o600); err != nil {
			return err
		}
		js.hasJob = true
	}
	return nil
}

// Has reports whether the job has a stream.
func (s *Spool) Has(jobID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.jobs[jobID]
	return ok
}

// Terminal reports whether the job's stream has its final event.
func (s *Spool) Terminal(jobID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	js, ok := s.jobs[jobID]
	return ok && js.terminal
}

// Append numbers ev, syncs it to disk and queues it for sending. It refuses events after the
// final one, so a stream never has two outcomes.
func (s *Spool) Append(jobID string, ev contracts.NodeEvent) (contracts.NodeEvent, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	js, ok := s.jobs[jobID]
	if !ok {
		return ev, fmt.Errorf("spool %s: stream not begun", jobID)
	}
	if js.terminal {
		return ev, fmt.Errorf("spool %s: stream already has its final event", jobID)
	}
	ev.Seq = js.lastSeq + 1
	if ev.At == "" {
		ev.At = s.now().UTC().Format(time.RFC3339Nano)
	}
	line, err := json.Marshal(ev)
	if err != nil {
		return ev, fmt.Errorf("spool %s: encode event: %w", jobID, err)
	}
	f, err := os.OpenFile(filepath.Join(s.dir, jobID, "events.jsonl"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return ev, fmt.Errorf("spool %s: %w", jobID, err)
	}
	_, werr := f.Write(append(line, '\n'))
	serr := f.Sync()
	cerr := f.Close()
	if err := errors.Join(werr, serr, cerr); err != nil {
		return ev, fmt.Errorf("spool %s: write event: %w", jobID, err)
	}
	js.lastSeq = ev.Seq
	if js.dropped {
		js.acked = ev.Seq
	} else {
		js.unacked = append(js.unacked, ev)
	}
	if IsTerminal(ev.Type) {
		js.terminal = true
		js.finishedAt = s.now()
	}
	if !js.dropped {
		select {
		case s.wake <- struct{}{}:
		default:
		}
	}
	return ev, nil
}

// Drop stops sending a job's events because the fleet no longer knows the job (it answered 404 or
// 410, for example after its site was deleted). The events stay on disk; later ones are recorded
// but never sent. The mark survives restarts.
func (s *Spool) Drop(jobID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	js, ok := s.jobs[jobID]
	if !ok {
		return nil
	}
	if !js.dropped {
		mark := []byte(s.now().UTC().Format(time.RFC3339) + "\n")
		if err := state.WriteFileAtomic(filepath.Join(s.dir, jobID, "dropped"), mark, 0o600); err != nil {
			return fmt.Errorf("spool %s: %w", jobID, err)
		}
		js.dropped = true
	}
	js.unacked, js.acked = nil, js.lastSeq
	return nil
}

// Dropped reports whether the job's events are no longer sent.
func (s *Spool) Dropped(jobID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	js, ok := s.jobs[jobID]
	return ok && js.dropped
}

// Pending returns each job's unconfirmed events, oldest job first, at most max events per job.
func (s *Spool) Pending(max int) []Pending {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Pending
	for id, js := range s.jobs {
		if len(js.unacked) == 0 {
			continue
		}
		n := min(len(js.unacked), max)
		out = append(out, Pending{JobID: id, Events: slices.Clone(js.unacked[:n])})
	}
	slices.SortFunc(out, func(a, b Pending) int { return strings.Compare(a.Events[0].At+a.JobID, b.Events[0].At+b.JobID) })
	return out
}

// Ack records that the fleet has every event up to seq.
func (s *Spool) Ack(jobID string, seq int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	js, ok := s.jobs[jobID]
	if !ok || seq <= js.acked {
		return nil
	}
	if err := state.WriteFileAtomic(filepath.Join(s.dir, jobID, "acked"), []byte(strconv.FormatInt(seq, 10)), 0o600); err != nil {
		return err
	}
	js.acked = seq
	i := 0
	for i < len(js.unacked) && js.unacked[i].Seq <= seq {
		i++
	}
	js.unacked = js.unacked[i:]
	return nil
}

// Interrupted lists accepted jobs that never got a final event.
func (s *Spool) Interrupted() ([]Interrupted, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Interrupted
	for id, js := range s.jobs {
		if js.terminal || !js.hasJob {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(s.dir, id, "job.json"))
		if err != nil {
			return nil, fmt.Errorf("spool %s: %w", id, err)
		}
		out = append(out, Interrupted{JobID: id, RawJob: raw, LastSeq: js.lastSeq})
	}
	slices.SortFunc(out, func(a, b Interrupted) int { return strings.Compare(a.JobID, b.JobID) })
	return out, nil
}

// Prune deletes the folders of finished, fully confirmed jobs that ended more than age ago.
func (s *Spool) Prune(age time.Duration) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cutoff := s.now().Add(-age)
	n := 0
	for id, js := range s.jobs {
		if !js.terminal || js.acked < js.lastSeq || js.finishedAt.After(cutoff) {
			continue
		}
		if err := os.RemoveAll(filepath.Join(s.dir, id)); err != nil {
			return n, fmt.Errorf("prune spool %s: %w", id, err)
		}
		delete(s.jobs, id)
		n++
	}
	return n, nil
}

// Wake fires after each Append, so the sender can flush at once.
func (s *Spool) Wake() <-chan struct{} { return s.wake }

// Nudge asks the sender to flush, for example after a duplicate delivery.
func (s *Spool) Nudge() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// ReadLines returns a file's lines; used by tests and the check command.
func ReadLines(path string) ([]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []string
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		out = append(out, sc.Text())
	}
	return out, sc.Err()
}
