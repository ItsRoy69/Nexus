package manager

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"nexus.local/node-agent/internal/state"
)

var (
	digestRef   = regexp.MustCompile(`^[a-z0-9]+([._/:-][a-z0-9]+)*@sha256:[a-f0-9]{64}$`)
	unsafeChars = regexp.MustCompile(`[^a-zA-Z0-9_.-]`)
)

// Container runs images with Docker, pinned by digest and published on 127.0.0.1 only.
type Container struct {
	Runner Runner
	Docker string
	EnvDir string
}

func (c *Container) Name() string { return "container" }

// ContainerName is the Docker name of an instance.
func ContainerName(inst Instance) string {
	return unsafeChars.ReplaceAllString(inst.Base+"-"+inst.Version, "_")
}

// PinnedImage returns repository@sha256:<digest> for an image reference and its digest.
func PinnedImage(ref, digest string) (string, error) {
	repo := ref
	if i := strings.Index(repo, "@"); i >= 0 {
		if repo[i+1:] != "sha256:"+digest {
			return "", errors.New("image reference pins another digest")
		}
		repo = repo[:i]
	}
	if i := strings.LastIndex(repo, ":"); i > strings.LastIndex(repo, "/") {
		repo = repo[:i] // drop the tag: the digest decides
	}
	pinned := repo + "@sha256:" + digest
	if !digestRef.MatchString(pinned) {
		return "", fmt.Errorf("image reference %q is not valid", ref)
	}
	return pinned, nil
}

// Pull fetches the pinned image.
func (c *Container) Pull(ctx context.Context, image string) (Result, error) {
	if !digestRef.MatchString(image) {
		return Result{}, errors.New("image must be pinned by digest")
	}
	return c.Runner.Run(ctx, Cmd{Argv: []string{c.Docker, "pull", "--quiet", image}})
}

// ImagePresent reports whether the pinned image is already local.
func (c *Container) ImagePresent(ctx context.Context, image string) bool {
	r, err := c.Runner.Run(ctx, Cmd{Argv: []string{c.Docker, "image", "inspect", "--format", "{{.Id}}", image}})
	return err == nil && r.ExitCode == 0
}

func (c *Container) envFile(inst Instance) string {
	return filepath.Join(c.EnvDir, ContainerName(inst)+".env")
}

// RunArgs is the docker run argv for a long-running instance.
func (c *Container) RunArgs(inst Instance) []string {
	cport := inst.ContainerPort
	if cport == 0 {
		cport = 8080
	}
	args := []string{c.Docker, "run", "--detach", "--name", ContainerName(inst),
		"--restart", "unless-stopped", "--read-only", "--tmpfs", "/tmp",
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--pids-limit", "512",
		"--env-file", c.envFile(inst), "--env", "PORT=" + strconv.Itoa(cport),
		"--publish", "127.0.0.1:" + strconv.Itoa(inst.Port) + ":" + strconv.Itoa(cport),
		"--label", "nexus.service=" + inst.Service, "--label", "nexus.version=" + inst.Version,
		inst.Image}
	return append(args, inst.Argv...)
}

func (c *Container) writeEnv(inst Instance) error {
	if err := os.MkdirAll(c.EnvDir, 0o700); err != nil {
		return fmt.Errorf("container: %w", err)
	}
	var b strings.Builder
	for _, kv := range EnvList(inst.Env)[len(BaseEnv()):] {
		if err := checkWord("environment", kv); err != nil {
			return err
		}
		b.WriteString(kv + "\n")
	}
	return state.WriteFileAtomic(c.envFile(inst), []byte(b.String()), 0o600)
}

// Start runs the container unless it is already running.
func (c *Container) Start(ctx context.Context, inst Instance) error {
	if !digestRef.MatchString(inst.Image) {
		return errors.New("container: image must be pinned by digest")
	}
	r, err := c.Runner.Run(ctx, Cmd{Argv: []string{c.Docker, "inspect", "--format", "{{.State.Running}}", ContainerName(inst)}})
	if err != nil {
		return fmt.Errorf("container: %w", err)
	}
	if r.ExitCode == 0 {
		if strings.TrimSpace(string(r.Output)) == "true" {
			return nil
		}
		if rr, err := c.Runner.Run(ctx, Cmd{Argv: []string{c.Docker, "rm", "--force", ContainerName(inst)}}); err != nil || rr.ExitCode != 0 {
			return fmt.Errorf("container: remove stopped %s: %s", ContainerName(inst), outputOr(rr, err))
		}
	}
	if err := c.writeEnv(inst); err != nil {
		return err
	}
	if rr, err := c.Runner.Run(ctx, Cmd{Argv: c.RunArgs(inst)}); err != nil || rr.ExitCode != 0 {
		return fmt.Errorf("container: run %s: %s", ContainerName(inst), outputOr(rr, err))
	}
	return nil
}

// Running asks Docker whether the container runs.
func (c *Container) Running(ctx context.Context, inst Instance) (bool, error) {
	r, err := c.Runner.Run(ctx, Cmd{Argv: []string{c.Docker, "inspect", "--format", "{{.State.Running}}", ContainerName(inst)}})
	if err != nil {
		return false, fmt.Errorf("container: %w", err)
	}
	return r.ExitCode == 0 && strings.TrimSpace(string(r.Output)) == "true", nil
}

// Stop removes the container.
func (c *Container) Stop(ctx context.Context, inst Instance) (bool, error) {
	running, err := c.Running(ctx, inst)
	if err != nil {
		return false, err
	}
	r, err := c.Runner.Run(ctx, Cmd{Argv: []string{c.Docker, "rm", "--force", ContainerName(inst)}})
	if err != nil {
		return false, fmt.Errorf("container: %w", err)
	}
	if r.ExitCode != 0 && !strings.Contains(string(r.Output), "No such container") {
		return false, fmt.Errorf("container: remove %s: %s", ContainerName(inst), outputOr(r, nil))
	}
	_ = os.Remove(c.envFile(inst))
	return running, nil
}

// RunOnce runs a suite image to completion and removes it.
func (c *Container) RunOnce(ctx context.Context, inst Instance) (Result, error) {
	if !digestRef.MatchString(inst.Image) {
		return Result{}, errors.New("container: image must be pinned by digest")
	}
	if err := c.writeEnv(inst); err != nil {
		return Result{}, err
	}
	defer os.Remove(c.envFile(inst))
	args := []string{c.Docker, "run", "--rm", "--name", ContainerName(inst) + "-suite-" + randomSuffix(),
		"--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
		"--pids-limit", "512", "--env-file", c.envFile(inst), inst.Image}
	return c.Runner.Run(ctx, Cmd{Argv: append(args, inst.Argv...), OnLine: inst.OnLine})
}
