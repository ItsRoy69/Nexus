package manager

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"nexus.local/node-agent/internal/state"
)

var cronFieldPattern = regexp.MustCompile(`^[0-9*/,-]+$`)

// Cron runs scheduled workloads only (kind "scheduled"). Each service has one file,
// /etc/cron.d/nexus-<site>-<service>, pointing at the active release; switching versions replaces
// the file atomically. Start only prepares a version; Activate makes it the one cron runs.
type Cron struct {
	Dir  string // /etc/cron.d
	User string
}

func (c *Cron) Name() string { return "cron" }

func (c *Cron) file(inst Instance) string { return filepath.Join(c.Dir, inst.Base) }

// Line renders the cron entry. Cron runs its command through /bin/sh, so every word is
// single-quoted, and "%" (which cron turns into a newline) is refused.
func (c *Cron) Line(inst Instance) (string, error) {
	fields := strings.Fields(inst.Schedule)
	if len(fields) != 5 {
		return "", errors.New("cron needs a five-field schedule")
	}
	for _, f := range fields {
		if !cronFieldPattern.MatchString(f) {
			return "", fmt.Errorf("cron schedule field %q is not valid", f)
		}
	}
	if len(inst.Argv) == 0 {
		return "", errors.New("empty command")
	}
	words := []string{"cd", shQuote(inst.ReleaseDir), "&&", "exec", "/usr/bin/env", "-i", shQuote("PATH=/usr/local/bin:/usr/bin:/bin")}
	keys := make([]string, 0, len(inst.Env))
	for k := range inst.Env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		words = append(words, shQuote(k+"="+inst.Env[k]))
	}
	for _, a := range inst.Argv {
		words = append(words, shQuote(a))
	}
	line := strings.Join(fields, " ") + " " + c.User + " " + strings.Join(words, " ")
	if strings.ContainsAny(line, "%\x00\n\r") {
		return "", errors.New("cron command can't contain %, NUL or a line break")
	}
	return line, nil
}

func shQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

// Start checks that the version can be scheduled; it doesn't change what cron runs.
func (c *Cron) Start(_ context.Context, inst Instance) error {
	_, err := c.Line(inst)
	return err
}

// Activate points the service's cron file at this version, replacing the file atomically.
func (c *Cron) Activate(inst Instance) error {
	line, err := c.Line(inst)
	if err != nil {
		return err
	}
	content := fmt.Sprintf("# Managed by nexus-agent. version=%s\n# The agent replaces this file atomically; do not edit.\nSHELL=/bin/sh\n%s\n", inst.Version, line)
	if err := os.MkdirAll(c.Dir, 0o755); err != nil {
		return fmt.Errorf("cron: %w", err)
	}
	return state.WriteFileAtomic(c.file(inst), []byte(content), 0o644)
}

// ActiveVersion reads which version the service's cron file runs.
func (c *Cron) ActiveVersion(inst Instance) (string, bool, error) {
	f, err := os.Open(c.file(inst))
	if errors.Is(err, os.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("cron: %w", err)
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	if sc.Scan() {
		if v, ok := strings.CutPrefix(sc.Text(), "# Managed by nexus-agent. version="); ok {
			return v, true, nil
		}
	}
	return "", false, fmt.Errorf("cron: %s was not written by the agent", c.file(inst))
}

// Running reports whether cron runs this version.
func (c *Cron) Running(_ context.Context, inst Instance) (bool, error) {
	v, ok, err := c.ActiveVersion(inst)
	return ok && v == inst.Version, err
}

// Stop removes the cron file when it runs this version; any other version is left alone.
func (c *Cron) Stop(ctx context.Context, inst Instance) (bool, error) {
	ok, err := c.Running(ctx, inst)
	if err != nil || !ok {
		return false, err
	}
	if err := os.Remove(c.file(inst)); err != nil {
		return false, fmt.Errorf("cron: %w", err)
	}
	return true, nil
}

// RunOnce is not offered: suites run under systemd, container or supervised.
func (c *Cron) RunOnce(context.Context, Instance) (Result, error) {
	return Result{}, errors.New("suites don't run under cron")
}
