package manager_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"nexus.local/node-agent/internal/manager"
)

// fakeRunner records every command and answers from a script keyed by the command's words.
type fakeRunner struct {
	mu      sync.Mutex
	calls   [][]string
	answers func(argv []string) manager.Result
}

func (f *fakeRunner) Run(_ context.Context, c manager.Cmd) (manager.Result, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, slices.Clone(c.Argv))
	if f.answers != nil {
		return f.answers(c.Argv), nil
	}
	return manager.Result{}, nil
}

func (f *fakeRunner) joined() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, len(f.calls))
	for i, c := range f.calls {
		out[i] = strings.Join(c, " ")
	}
	return out
}

func instance(dir string) manager.Instance {
	return manager.Instance{
		Name: "nexus-3f2a9c1b04de-checkout@2.4", Base: "nexus-3f2a9c1b04de-checkout", SiteKey: "3f2a9c1b04de",
		Service: "checkout", Version: "2.4", ReleaseDir: filepath.Join(dir, "releases", "checkout", "2.4"),
		Argv: []string{"/usr/bin/node", filepath.Join(dir, "releases", "checkout", "2.4", "server.js")},
		Env:  map[string]string{"PORT": "20123", "HOST": "127.0.0.1", "NODE_NAME": "eu-1-a", "API_KEY": `se"cr$et`},
		Port: 20123, User: "nexus-svc",
	}
}

func TestSystemdUnitsAndCommands(t *testing.T) {
	dir := t.TempDir()
	active := false
	fr := &fakeRunner{answers: func(argv []string) manager.Result {
		switch {
		case slices.Contains(argv, "is-active"):
			if active {
				return manager.Result{ExitCode: 0}
			}
			return manager.Result{ExitCode: 3}
		case slices.Contains(argv, "start"):
			active = true
		case slices.Contains(argv, "stop"):
			active = false
		}
		return manager.Result{}
	}}
	s := &manager.Systemd{Runner: fr, UnitDir: filepath.Join(dir, "units"), EnvDir: filepath.Join(dir, "env"), User: "nexus-svc",
		Systemctl: "/usr/bin/systemctl", SystemdRun: "/usr/bin/systemd-run"}
	inst := instance(dir)
	if err := s.Start(context.Background(), inst); err != nil {
		t.Fatal(err)
	}
	tpl, err := os.ReadFile(filepath.Join(dir, "units", "nexus-3f2a9c1b04de-checkout@.service"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"User=nexus-svc", "NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=yes",
		"PrivateTmp=yes", "CapabilityBoundingSet=\n", "RestrictSUIDSGID=yes", "Restart=on-failure"} {
		if !strings.Contains(string(tpl), want) {
			t.Errorf("template unit lacks %q", want)
		}
	}
	drop, err := os.ReadFile(filepath.Join(dir, "units", "nexus-3f2a9c1b04de-checkout@2.4.service.d", "10-nexus.conf"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(drop), "ExecStart=\nExecStart=\"/usr/bin/node\" \""+inst.Argv[1]+"\"") {
		t.Errorf("drop-in ExecStart:\n%s", drop)
	}
	env, err := os.ReadFile(filepath.Join(dir, "env", "nexus-3f2a9c1b04de-checkout@2.4.env"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(env), `API_KEY="se\"cr$et"`) {
		t.Errorf("environment file:\n%s", env)
	}
	if fi, _ := os.Stat(filepath.Join(dir, "env", "nexus-3f2a9c1b04de-checkout@2.4.env")); fi.Mode().Perm() != 0o600 {
		t.Errorf("environment file mode %v, want 0600", fi.Mode().Perm())
	}
	want := []string{
		"/usr/bin/systemctl is-active --quiet nexus-3f2a9c1b04de-checkout@2.4.service",
		"/usr/bin/systemctl daemon-reload",
		"/usr/bin/systemctl start nexus-3f2a9c1b04de-checkout@2.4.service",
		"/usr/bin/systemctl is-active --quiet nexus-3f2a9c1b04de-checkout@2.4.service",
	}
	if got := fr.joined(); !slices.Equal(got, want) {
		t.Fatalf("commands:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	// Start again is a no-op.
	if err := s.Start(context.Background(), inst); err != nil || len(fr.joined()) != 5 {
		t.Fatalf("second start: %v, %d calls", err, len(fr.joined()))
	}
	stopped, err := s.Stop(context.Background(), inst)
	if err != nil || !stopped {
		t.Fatalf("stop: %v %v", stopped, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "env", "nexus-3f2a9c1b04de-checkout@2.4.env")); !errors.Is(err, os.ErrNotExist) {
		t.Error("stop left the environment file")
	}
}

func TestSystemdQuoting(t *testing.T) {
	got, err := manager.QuoteExec([]string{"/bin/app", "--name=a b", `quo"te`, "100%", "$HOME"})
	if err != nil {
		t.Fatal(err)
	}
	if want := `"/bin/app" "--name=a b" "quo\"te" "100%%" "$$HOME"`; got != want {
		t.Fatalf("QuoteExec = %s, want %s", got, want)
	}
	if _, err := manager.QuoteExec([]string{"/bin/app", "a\nExecStartPre=/bin/evil"}); err == nil {
		t.Fatal("a line break in a word was accepted")
	}
	if got := manager.EscapeInstance("2.4+build/1"); got != `2.4\x2bbuild\x2f1` {
		t.Fatalf("EscapeInstance = %s", got)
	}
}

func TestSystemdRunOnceArgv(t *testing.T) {
	dir := t.TempDir()
	fr := &fakeRunner{}
	s := &manager.Systemd{Runner: fr, UnitDir: dir, EnvDir: filepath.Join(dir, "env"), User: "nexus-svc", Systemctl: "systemctl", SystemdRun: "/usr/bin/systemd-run"}
	inst := instance(dir)
	inst.Argv = []string{filepath.Join(inst.ReleaseDir, "bin", "regression"), "--fast"}
	if _, err := s.RunOnce(context.Background(), inst); err != nil {
		t.Fatal(err)
	}
	call := fr.joined()[0]
	for _, want := range []string{"/usr/bin/systemd-run --wait --collect --pipe", "--uid=nexus-svc", "--property=NoNewPrivileges=yes",
		"--property=ProtectSystem=strict", "-- " + inst.Argv[0] + " --fast"} {
		if !strings.Contains(call, want) {
			t.Errorf("systemd-run argv lacks %q:\n%s", want, call)
		}
	}
}

func TestCronFile(t *testing.T) {
	dir := t.TempDir()
	c := &manager.Cron{Dir: dir, User: "nexus-svc"}
	inst := instance(dir)
	inst.Schedule = "*/15 * * * *"
	inst.Env = map[string]string{"REPORT": "it's"}
	line, err := c.Line(inst)
	if err != nil {
		t.Fatal(err)
	}
	want := "*/15 * * * * nexus-svc cd '" + inst.ReleaseDir + "' && exec /usr/bin/env -i 'PATH=/usr/local/bin:/usr/bin:/bin' 'REPORT=it'\\''s' '/usr/bin/node' '" + inst.Argv[1] + "'"
	if line != want {
		t.Fatalf("cron line:\n%s\nwant:\n%s", line, want)
	}
	if err := c.Start(context.Background(), inst); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, inst.Base)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("start must not change what cron runs")
	}
	if err := c.Activate(inst); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(dir, inst.Base))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(b), "# Managed by nexus-agent. version=2.4\n") || !strings.Contains(string(b), "SHELL=/bin/sh\n"+want+"\n") {
		t.Fatalf("cron file:\n%s", b)
	}
	if fi, _ := os.Stat(filepath.Join(dir, inst.Base)); fi.Mode().Perm() != 0o644 {
		t.Fatalf("cron file mode %v", fi.Mode().Perm())
	}
	// Switching to 2.5 replaces the file; stopping 2.4 then leaves 2.5 alone.
	next := inst
	next.Version = "2.5"
	if err := c.Activate(next); err != nil {
		t.Fatal(err)
	}
	if v, ok, _ := c.ActiveVersion(inst); !ok || v != "2.5" {
		t.Fatalf("active version %q", v)
	}
	if stopped, err := c.Stop(context.Background(), inst); err != nil || stopped {
		t.Fatalf("stopping the inactive version: %v %v", stopped, err)
	}
	if stopped, err := c.Stop(context.Background(), next); err != nil || !stopped {
		t.Fatalf("stopping the active version: %v %v", stopped, err)
	}
	left, _ := os.ReadDir(dir)
	if len(left) != 0 {
		t.Fatalf("cron dir not empty: %v", left)
	}
}

func TestCronRefusesInjection(t *testing.T) {
	c := &manager.Cron{Dir: t.TempDir(), User: "nexus-svc"}
	for name, mut := range map[string]func(*manager.Instance){
		"percent in an argument":   func(i *manager.Instance) { i.Argv = append(i.Argv, "100%") },
		"newline in env":           func(i *manager.Instance) { i.Env = map[string]string{"A": "x\n* * * * * root evil"} },
		"six-field schedule":       func(i *manager.Instance) { i.Schedule = "* * * * * root" },
		"shell text in schedule":   func(i *manager.Instance) { i.Schedule = "* * * * $(evil)" },
		"suites don't run on cron": nil,
	} {
		t.Run(name, func(t *testing.T) {
			inst := instance(t.TempDir())
			inst.Schedule = "0 3 * * *"
			if mut == nil {
				if _, err := c.RunOnce(context.Background(), inst); err == nil {
					t.Fatal("RunOnce under cron was accepted")
				}
				return
			}
			mut(&inst)
			if err := c.Activate(inst); err == nil {
				t.Fatal("accepted")
			}
		})
	}
}

func TestContainerArgv(t *testing.T) {
	dir := t.TempDir()
	fr := &fakeRunner{answers: func(argv []string) manager.Result {
		if slices.Contains(argv, "inspect") {
			return manager.Result{ExitCode: 1, Output: []byte("No such object")}
		}
		return manager.Result{}
	}}
	c := &manager.Container{Runner: fr, Docker: "/usr/bin/docker", EnvDir: filepath.Join(dir, "env")}
	image, err := manager.PinnedImage("registry.example/nexus/checkout:2.4", strings.Repeat("ab", 32))
	if err != nil {
		t.Fatal(err)
	}
	if image != "registry.example/nexus/checkout@sha256:"+strings.Repeat("ab", 32) {
		t.Fatalf("pinned image %s", image)
	}
	inst := instance(dir)
	inst.Image, inst.Argv, inst.ContainerPort = image, []string{"--workers", "2"}, 8080
	if err := c.Start(context.Background(), inst); err != nil {
		t.Fatal(err)
	}
	calls := fr.joined()
	run := calls[len(calls)-1]
	for _, want := range []string{"/usr/bin/docker run --detach --name nexus-3f2a9c1b04de-checkout-2.4", "--publish 127.0.0.1:20123:8080",
		"--cap-drop ALL", "--read-only", "--security-opt no-new-privileges:true", image + " --workers 2"} {
		if !strings.Contains(run, want) {
			t.Errorf("docker run lacks %q:\n%s", want, run)
		}
	}
	if strings.Contains(run, "0.0.0.0") || strings.Contains(run, "--privileged") {
		t.Errorf("docker run must publish on 127.0.0.1 only and never privileged:\n%s", run)
	}
	for _, bad := range []struct{ ref, digest string }{
		{"registry.example/x@sha256:" + strings.Repeat("cd", 32), strings.Repeat("ab", 32)},
		{"registry.example/x", "not-a-digest"},
		{"Registry Example/x", strings.Repeat("ab", 32)},
	} {
		if _, err := manager.PinnedImage(bad.ref, bad.digest); err == nil {
			t.Errorf("PinnedImage(%q, %q) accepted", bad.ref, bad.digest)
		}
	}
	inst.Image = "registry.example/x:latest"
	if err := c.Start(context.Background(), inst); err == nil {
		t.Fatal("an unpinned image was started")
	}
}

func TestSupervisedNeedsDev(t *testing.T) {
	s := &manager.Supervised{LogDir: t.TempDir()}
	inst := instance(t.TempDir())
	if err := s.Start(context.Background(), inst); !errors.Is(err, manager.ErrDevOnly) {
		t.Fatalf("Start without --dev: %v", err)
	}
	if _, err := s.RunOnce(context.Background(), inst); !errors.Is(err, manager.ErrDevOnly) {
		t.Fatalf("RunOnce without --dev: %v", err)
	}
	if _, err := s.Running(context.Background(), inst); !errors.Is(err, manager.ErrDevOnly) {
		t.Fatalf("Running without --dev: %v", err)
	}
}

func TestSupervisedRunsAndStops(t *testing.T) {
	sleep, err := lookAbs("sleep")
	if err != nil {
		t.Skip("sleep not found")
	}
	s := &manager.Supervised{Dev: true, LogDir: t.TempDir(), StartWait: 100 * time.Millisecond}
	defer s.Close()
	inst := instance(t.TempDir())
	inst.ReleaseDir = t.TempDir()
	inst.Argv = []string{sleep, "30"}
	if err := s.Start(context.Background(), inst); err != nil {
		t.Fatal(err)
	}
	if ok, _ := s.Running(context.Background(), inst); !ok {
		t.Fatal("not running after start")
	}
	if err := s.Start(context.Background(), inst); err != nil {
		t.Fatal("second start should be a no-op:", err)
	}
	if stopped, err := s.Stop(context.Background(), inst); err != nil || !stopped {
		t.Fatalf("stop: %v %v", stopped, err)
	}
	if ok, _ := s.Running(context.Background(), inst); ok {
		t.Fatal("still running after stop")
	}
	// A process that exits at once is a failed start.
	inst.Argv = []string{sleep, "not-a-number"}
	if err := s.Start(context.Background(), inst); err == nil {
		t.Fatal("a process that exits at once counted as started")
	}
}

func TestExecRunner(t *testing.T) {
	sh, err := lookAbs("sh")
	if err != nil {
		t.Skip("sh not found")
	}
	var lines []string
	var mu sync.Mutex
	r := manager.ExecRunner{MaxOutput: 4096}
	res, err := r.Run(context.Background(), manager.Cmd{Argv: []string{sh, "-c", "echo one; echo two >&2; exit 3"}, OnLine: func(l string) {
		mu.Lock()
		lines = append(lines, l)
		mu.Unlock()
	}})
	if err != nil || res.ExitCode != 3 || !strings.Contains(string(res.Output), "one") {
		t.Fatalf("result %+v err %v", res, err)
	}
	if !slices.Equal(lines, []string{"one", "two"}) {
		t.Fatalf("lines %q", lines)
	}
	// The environment is minimal: nothing leaks from the agent's own environment.
	t.Setenv("NEXUS_ENROL_TOKEN", "must-not-leak-0123456789")
	res, err = r.Run(context.Background(), manager.Cmd{Argv: []string{sh, "-c", "env"}})
	if err != nil || strings.Contains(string(res.Output), "must-not-leak") {
		t.Fatalf("child saw the agent's environment: %s", res.Output)
	}
	// Cancelling kills the whole process group.
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := r.Run(ctx, manager.Cmd{Argv: []string{sh, "-c", "sleep 30 & sleep 30"}}); err == nil {
		t.Fatal("a cancelled command reported success")
	}
	if time.Since(start) > 10*time.Second {
		t.Fatal("cancel did not kill the process group")
	}
}

func lookAbs(name string) (string, error) {
	for _, d := range []string{"/bin", "/usr/bin"} {
		p := filepath.Join(d, name)
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
			return p, nil
		}
	}
	return "", os.ErrNotExist
}
