package manager

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Supervised runs and restarts processes itself. Development only: it refuses to work without
// --dev, because the agent is not a hardened process supervisor.
type Supervised struct {
	Dev       bool
	LogDir    string
	StartWait time.Duration // how long a process must stay up to count as started

	mu    sync.Mutex
	procs map[string]*proc
}

type proc struct {
	inst     Instance
	cmd      *exec.Cmd
	done     chan struct{}
	stopping bool
	failed   bool
	restarts []time.Time
}

func (s *Supervised) Name() string { return "supervised" }

// LogFile is where an instance's output goes.
func (s *Supervised) LogFile(inst Instance) string { return filepath.Join(s.LogDir, inst.Name+".log") }

func (s *Supervised) spawn(inst Instance) (*exec.Cmd, chan struct{}, error) {
	if len(inst.Argv) == 0 {
		return nil, nil, errors.New("empty command")
	}
	if err := os.MkdirAll(s.LogDir, 0o700); err != nil {
		return nil, nil, fmt.Errorf("supervised: %w", err)
	}
	lf := s.LogFile(inst)
	if fi, err := os.Stat(lf); err == nil && fi.Size() > 10<<20 {
		_ = os.Truncate(lf, 0)
	}
	log, err := os.OpenFile(lf, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, nil, fmt.Errorf("supervised: %w", err)
	}
	cmd := &exec.Cmd{Path: inst.Argv[0], Args: inst.Argv, Env: EnvList(inst.Env), Dir: inst.ReleaseDir, Stdout: log, Stderr: log,
		SysProcAttr: &syscall.SysProcAttr{Setpgid: true}}
	if err := cmd.Start(); err != nil {
		_ = log.Close()
		return nil, nil, fmt.Errorf("supervised: start %s: %w", inst.Name, err)
	}
	done := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		_ = log.Close()
		close(done)
	}()
	return cmd, done, nil
}

// Start runs the instance and waits StartWait to see it stay up.
func (s *Supervised) Start(ctx context.Context, inst Instance) error {
	if !s.Dev {
		return ErrDevOnly
	}
	s.mu.Lock()
	if s.procs == nil {
		s.procs = map[string]*proc{}
	}
	if p, ok := s.procs[inst.Name]; ok {
		if !p.failed && alive(p.done) {
			s.mu.Unlock()
			return nil
		}
		// A dead or given-up process: make sure its watcher never restarts it beside the new one.
		p.stopping = true
	}
	cmd, done, err := s.spawn(inst)
	if err != nil {
		s.mu.Unlock()
		return err
	}
	p := &proc{inst: inst, cmd: cmd, done: done}
	s.procs[inst.Name] = p
	s.mu.Unlock()

	wait := s.StartWait
	if wait == 0 {
		wait = 500 * time.Millisecond
	}
	select {
	case <-done:
		s.mu.Lock()
		delete(s.procs, inst.Name)
		s.mu.Unlock()
		return fmt.Errorf("supervised: %s exited at once with status %d", inst.Name, cmd.ProcessState.ExitCode())
	case <-time.After(wait):
	case <-ctx.Done():
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		return ctx.Err()
	}
	go s.watch(p)
	return nil
}

// watch restarts a crashed process with backoff, giving up after five crashes in a minute.
func (s *Supervised) watch(p *proc) {
	for {
		s.mu.Lock()
		done := p.done
		s.mu.Unlock()
		<-done
		s.mu.Lock()
		if p.stopping {
			s.mu.Unlock()
			return
		}
		now := time.Now()
		recent := p.restarts[:0]
		for _, t := range p.restarts {
			if now.Sub(t) < time.Minute {
				recent = append(recent, t)
			}
		}
		p.restarts = append(recent, now)
		if len(p.restarts) > 5 {
			p.failed = true
			s.mu.Unlock()
			return
		}
		backoff := time.Duration(1<<min(len(p.restarts)-1, 5)) * time.Second
		s.mu.Unlock()
		time.Sleep(backoff)
		s.mu.Lock()
		if p.stopping {
			s.mu.Unlock()
			return
		}
		cmd, d, err := s.spawn(p.inst)
		if err != nil {
			p.failed = true
			s.mu.Unlock()
			return
		}
		p.cmd, p.done = cmd, d
		s.mu.Unlock()
	}
}

// Running reports whether the process is up.
func (s *Supervised) Running(_ context.Context, inst Instance) (bool, error) {
	if !s.Dev {
		return false, ErrDevOnly
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.procs[inst.Name]
	return ok && !p.failed && alive(p.done), nil
}

// Stop sends SIGTERM to the process group, then SIGKILL after ten seconds.
func (s *Supervised) Stop(ctx context.Context, inst Instance) (bool, error) {
	if !s.Dev {
		return false, ErrDevOnly
	}
	s.mu.Lock()
	p, ok := s.procs[inst.Name]
	if !ok {
		s.mu.Unlock()
		return false, nil
	}
	p.stopping = true
	cmd, done := p.cmd, p.done
	delete(s.procs, inst.Name)
	s.mu.Unlock()
	if !alive(done) {
		return false, nil
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-done
	case <-ctx.Done():
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-done
	}
	return true, nil
}

// RunOnce runs a suite in the foreground, killing its process group when ctx ends.
func (s *Supervised) RunOnce(ctx context.Context, inst Instance) (Result, error) {
	if !s.Dev {
		return Result{}, ErrDevOnly
	}
	return ExecRunner{MaxOutput: 64 << 10}.Run(ctx, Cmd{Argv: inst.Argv, Env: EnvList(inst.Env), Dir: inst.ReleaseDir, OnLine: inst.OnLine})
}

// Close stops every process; used on shutdown and in tests.
func (s *Supervised) Close() {
	s.mu.Lock()
	var insts []Instance
	for _, p := range s.procs {
		insts = append(insts, p.inst)
	}
	s.mu.Unlock()
	for _, inst := range insts {
		_, _ = s.Stop(context.Background(), inst)
	}
}

// LogTail returns the last n lines of an instance's log.
func (s *Supervised) LogTail(inst Instance, n int) []string {
	b, err := os.ReadFile(s.LogFile(inst))
	if err != nil {
		return nil
	}
	lines := strings.Split(strings.TrimRight(string(b), "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return lines
}

func alive(done chan struct{}) bool {
	select {
	case <-done:
		return false
	default:
		return true
	}
}
