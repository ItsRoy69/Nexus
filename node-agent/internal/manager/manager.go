// Package manager runs releases under a process manager (D18): systemd for long-running Linux
// services (the default), cron for scheduled workloads only, container for images, and
// supervised for development only. Every command is an argv run through a Runner, so tests use a
// fake and nothing ever goes through a shell, except the one cron line, whose every word is quoted.
package manager

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"sort"
	"strings"
	"syscall"
	"time"
)

// Cmd is one command: an argv, an environment and a working directory. OnLine, when set, gets
// each output line as it is written.
type Cmd struct {
	Argv   []string
	Env    []string
	Dir    string
	OnLine func(line string)
}

// Result is how a command ended.
type Result struct {
	ExitCode int
	Output   []byte // the tail of stdout and stderr together
	CPU      time.Duration
}

// Runner runs a command to completion. err is set only when the command could not run or ctx
// ended; a non-zero exit is reported in Result.ExitCode.
type Runner interface {
	Run(ctx context.Context, c Cmd) (Result, error)
}

// ExecRunner runs commands with os/exec in their own process group, killed as a group when ctx ends.
type ExecRunner struct {
	MaxOutput int
}

// Run implements Runner.
func (r ExecRunner) Run(ctx context.Context, c Cmd) (Result, error) {
	if len(c.Argv) == 0 {
		return Result{}, errors.New("empty command")
	}
	cmd := exec.CommandContext(ctx, c.Argv[0], c.Argv[1:]...)
	cmd.Env = c.Env
	if cmd.Env == nil {
		cmd.Env = BaseEnv()
	}
	cmd.Dir = c.Dir
	buf := &TailBuffer{Max: max(r.MaxOutput, 4096)}
	var out io.Writer = buf
	var lw *lineWriter
	if c.OnLine != nil {
		lw = &lineWriter{fn: c.OnLine}
		out = io.MultiWriter(buf, lw)
	}
	cmd.Stdout, cmd.Stderr = out, out
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = 5 * time.Second
	err := cmd.Run()
	if lw != nil {
		lw.flush()
	}
	res := Result{Output: buf.Bytes()}
	if ps := cmd.ProcessState; ps != nil {
		res.ExitCode = ps.ExitCode()
		res.CPU = ps.UserTime() + ps.SystemTime()
	}
	if ctx.Err() != nil {
		return res, ctx.Err()
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return res, nil
	}
	return res, err
}

// BaseEnv is the minimal environment child processes start from.
func BaseEnv() []string {
	return []string{"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "LANG=C.UTF-8"}
}

// EnvList renders a map as sorted KEY=VALUE pairs after the base environment.
func EnvList(env map[string]string) []string {
	out := BaseEnv()
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		out = append(out, k+"="+env[k])
	}
	return out
}

// TailBuffer keeps the last Max bytes written to it.
type TailBuffer struct {
	Max int
	b   []byte
}

func (t *TailBuffer) Write(p []byte) (int, error) {
	t.b = append(t.b, p...)
	if len(t.b) > 2*t.Max {
		t.b = slices.Clone(t.b[len(t.b)-t.Max:])
	}
	return len(p), nil
}

// Bytes returns at most Max of the latest bytes.
func (t *TailBuffer) Bytes() []byte {
	if len(t.b) > t.Max {
		return slices.Clone(t.b[len(t.b)-t.Max:])
	}
	return slices.Clone(t.b)
}

// lineWriter calls fn for each complete line; a line longer than 4 KiB is cut.
type lineWriter struct {
	fn  func(string)
	buf []byte
}

func (w *lineWriter) Write(p []byte) (int, error) {
	w.buf = append(w.buf, p...)
	for {
		i := bytes.IndexByte(w.buf, '\n')
		if i < 0 {
			if len(w.buf) > 4096 {
				w.fn(string(w.buf[:4096]))
				w.buf = w.buf[4096:]
				continue
			}
			return len(p), nil
		}
		w.fn(strings.TrimRight(string(w.buf[:i]), "\r"))
		w.buf = w.buf[i+1:]
	}
}

func (w *lineWriter) flush() {
	if len(w.buf) > 0 {
		w.fn(string(w.buf))
		w.buf = nil
	}
}

// Instance is one version of one site's service on this node.
type Instance struct {
	Name          string // the instance: unit, container or process name
	Base          string // the service's name on the node, e.g. nexus-3f2a9c1b04de-checkout
	SiteKey       string
	Service       string
	Version       string
	ReleaseDir    string
	Argv          []string
	Env           map[string]string
	Port          int    // internal port on 127.0.0.1; 0 for suites and scheduled jobs
	Image         string // container only: repository@sha256:<digest>
	ContainerPort int
	Schedule      string            // cron only
	User          string            // workload user for systemd and cron
	OnLine        func(line string) // suites: called for each output line
}

// Manager starts, stops and checks instances.
type Manager interface {
	Name() string
	// Start runs the instance; already running is success (idempotent).
	Start(ctx context.Context, inst Instance) error
	// Stop stops the instance and reports whether it was running.
	Stop(ctx context.Context, inst Instance) (bool, error)
	Running(ctx context.Context, inst Instance) (bool, error)
	// RunOnce runs a suite to completion within ctx.
	RunOnce(ctx context.Context, inst Instance) (Result, error)
}

// ErrDevOnly is returned when the supervised manager is used without --dev.
var ErrDevOnly = errors.New("the supervised manager runs only in development (--dev)")

// Available lists the process managers this host can use.
func Available(dev bool, lookPath func(string) (string, error)) []string {
	var out []string
	if _, err := lookPath("systemctl"); err == nil && isDir("/run/systemd/system") {
		out = append(out, "systemd")
	}
	if isDir("/etc/cron.d") {
		out = append(out, "cron")
	}
	if _, err := lookPath("docker"); err == nil {
		out = append(out, "container")
	}
	if dev {
		out = append(out, "supervised")
	}
	return out
}

func isDir(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.IsDir()
}

// checkWord refuses characters that could break a generated unit, cron line or env file.
func checkWord(what, s string) error {
	if strings.ContainsAny(s, "\x00\n\r") {
		return fmt.Errorf("%s contains a control character", what)
	}
	return nil
}
