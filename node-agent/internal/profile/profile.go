// Package profile turns a runtime spec and a release into the argv a process manager runs (D18).
// The command comes from the node's built-in profile for the runtime or from the admin catalog's
// entrypoint, never from a ticket or a model; it is an argv with no shell. An entrypoint must
// start with the runtime's interpreter or a program inside the release.
package profile

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"nexus.local/contracts"
)

// ErrUnsupported means the node can't run this runtime (UNSUPPORTED_RUNTIME).
var ErrUnsupported = errors.New("runtime is not supported on this node")

// ErrNotAllowed means the command would run something outside the profile or the release.
var ErrNotAllowed = errors.New("command is not allowed")

// Interpreters are absolute paths to the programs the profiles use; "" when missing.
type Interpreters struct {
	Node   string
	Python string
	Java   string
	PM2    string
}

// LookupInterpreters finds the interpreters on PATH.
func LookupInterpreters(lookPath func(string) (string, error)) Interpreters {
	find := func(names ...string) string {
		for _, n := range names {
			if p, err := lookPath(n); err == nil {
				if abs, err := filepath.Abs(p); err == nil {
					return abs
				}
				return p
			}
		}
		return ""
	}
	return Interpreters{
		Node:   find("node", "nodejs"),
		Python: find("python3"),
		Java:   find("java"),
		PM2:    find("pm2-runtime"),
	}
}

// Detect picks the runtime of an unpacked release (runtime.type "auto").
func Detect(releaseDir, service string) (string, error) {
	switch {
	case isFile(filepath.Join(releaseDir, "package.json")):
		return "node", nil
	case isFile(filepath.Join(releaseDir, "pyproject.toml")), isFile(filepath.Join(releaseDir, "requirements.txt")),
		isFile(filepath.Join(releaseDir, "app.py")):
		return "python", nil
	}
	jars, _ := filepath.Glob(filepath.Join(releaseDir, "*.jar"))
	if len(jars) == 1 {
		return "java", nil
	}
	if len(jars) > 1 {
		return "", fmt.Errorf("%w: several jars in the release", ErrUnsupported)
	}
	if isExecutable(filepath.Join(releaseDir, "bin", service)) {
		return "binary", nil
	}
	return "", fmt.Errorf("%w: no package.json, pyproject.toml, requirements.txt, app.py, *.jar or bin/%s", ErrUnsupported, service)
}

// Input describes one process to run.
type Input struct {
	Spec       contracts.RuntimeSpec
	ReleaseDir string
	Service    string
	Version    string
	Port       int      // internal port; 0 for suites
	Args       []string // run_suite arguments, appended
	Interp     Interpreters
}

// Command is a resolved, shell-free process description.
type Command struct {
	Type     string
	Launcher string
	Argv     []string
	Dir      string
	Env      map[string]string
}

// Resolve builds the command. Container runtimes are handled by the container manager.
func Resolve(in Input) (Command, error) {
	typ := string(in.Spec.Type)
	if typ == "auto" {
		d, err := Detect(in.ReleaseDir, in.Service)
		if err != nil {
			return Command{}, err
		}
		typ = d
	}
	launcher := string(in.Spec.Launcher)
	if launcher == "" {
		launcher = "none"
	}
	cmd := Command{Type: typ, Launcher: launcher, Dir: in.ReleaseDir, Env: map[string]string{}}
	if typ == "container" {
		return cmd, nil
	}
	var argv []string
	var err error
	if len(in.Spec.Entrypoint) > 0 {
		argv, err = fromEntrypoint(in, typ, launcher)
	} else {
		argv, err = builtin(in, typ, launcher)
	}
	if err != nil {
		return Command{}, err
	}
	cmd.Argv = append(argv, in.Args...)
	for k, v := range in.Spec.Env {
		cmd.Env[k] = v
	}
	if in.Port > 0 {
		cmd.Env["PORT"] = strconv.Itoa(in.Port)
	}
	cmd.Env["HOST"] = "127.0.0.1"
	cmd.Env["NEXUS_SERVICE"] = in.Service
	cmd.Env["NEXUS_VERSION"] = in.Version
	return cmd, nil
}

func tokens(in Input) *strings.Replacer {
	return strings.NewReplacer("{port}", strconv.Itoa(in.Port), "{releaseDir}", in.ReleaseDir, "{version}", in.Version)
}

func fromEntrypoint(in Input, typ, launcher string) ([]string, error) {
	r := tokens(in)
	argv := make([]string, len(in.Spec.Entrypoint))
	for i, a := range in.Spec.Entrypoint {
		argv[i] = r.Replace(a)
	}
	first := argv[0]
	need := func(path, name string) (string, error) {
		if path == "" {
			return "", fmt.Errorf("%w: %s is not installed", ErrUnsupported, name)
		}
		return path, nil
	}
	var err error
	switch {
	case first == "node" && typ == "node":
		argv[0], err = need(in.Interp.Node, "node")
	case (first == "python3" || first == "python") && typ == "python":
		argv[0], err = need(in.Interp.Python, "python3")
	case first == "java" && typ == "java":
		argv[0], err = need(in.Interp.Java, "java")
	case first == "pm2-runtime" && typ == "node" && launcher == "pm2":
		argv[0], err = need(in.Interp.PM2, "pm2-runtime")
	default:
		p := first
		if !filepath.IsAbs(p) {
			if !strings.Contains(p, "/") {
				return nil, fmt.Errorf("%w: entrypoint must start with the runtime's interpreter or a program in the release", ErrNotAllowed)
			}
			p = filepath.Join(in.ReleaseDir, p)
		}
		p, err = inRelease(in.ReleaseDir, p)
		if err != nil {
			return nil, err
		}
		if !isExecutable(p) {
			return nil, fmt.Errorf("%w: %s is not an executable file in the release", ErrUnsupported, filepath.Base(p))
		}
		argv[0] = p
	}
	if err != nil {
		return nil, err
	}
	return argv, nil
}

func builtin(in Input, typ, launcher string) ([]string, error) {
	port := strconv.Itoa(in.Port)
	switch typ {
	case "node":
		main, err := nodeMain(in.ReleaseDir)
		if err != nil {
			return nil, err
		}
		if launcher == "pm2" {
			if in.Interp.PM2 == "" {
				return nil, fmt.Errorf("%w: pm2-runtime is not installed", ErrUnsupported)
			}
			return []string{in.Interp.PM2, main}, nil
		}
		if in.Interp.Node == "" {
			return nil, fmt.Errorf("%w: node is not installed", ErrUnsupported)
		}
		return []string{in.Interp.Node, main}, nil
	case "python":
		if in.Interp.Python == "" {
			return nil, fmt.Errorf("%w: python3 is not installed", ErrUnsupported)
		}
		switch launcher {
		case "uvicorn":
			return []string{in.Interp.Python, "-m", "uvicorn", "app:app", "--host", "127.0.0.1", "--port", port}, nil
		case "gunicorn":
			return []string{in.Interp.Python, "-m", "gunicorn", "--bind", "127.0.0.1:" + port, "app:app"}, nil
		}
		for _, f := range []string{"app.py", "main.py"} {
			if p := filepath.Join(in.ReleaseDir, f); isFile(p) {
				return []string{in.Interp.Python, p}, nil
			}
		}
		return nil, fmt.Errorf("%w: no app.py or main.py; set an entrypoint", ErrUnsupported)
	case "java":
		if in.Interp.Java == "" {
			return nil, fmt.Errorf("%w: java is not installed", ErrUnsupported)
		}
		jars, _ := filepath.Glob(filepath.Join(in.ReleaseDir, "*.jar"))
		if len(jars) != 1 {
			return nil, fmt.Errorf("%w: the release needs exactly one jar, or an entrypoint", ErrUnsupported)
		}
		return []string{in.Interp.Java, "-jar", jars[0]}, nil
	case "go", "binary":
		p := filepath.Join(in.ReleaseDir, "bin", in.Service)
		if !isExecutable(p) {
			return nil, fmt.Errorf("%w: bin/%s is missing or not executable", ErrUnsupported, in.Service)
		}
		return []string{p}, nil
	}
	return nil, fmt.Errorf("%w: runtime %q", ErrUnsupported, typ)
}

func nodeMain(dir string) (string, error) {
	if b, err := os.ReadFile(filepath.Join(dir, "package.json")); err == nil {
		var pkg struct {
			Main string `json:"main"`
		}
		if json.Unmarshal(b, &pkg) == nil && pkg.Main != "" {
			p, err := inRelease(dir, filepath.Join(dir, pkg.Main))
			if err != nil {
				return "", err
			}
			if isFile(p) {
				return p, nil
			}
		}
	}
	for _, f := range []string{"server.js", "index.js", "app.js"} {
		if p := filepath.Join(dir, f); isFile(p) {
			return p, nil
		}
	}
	return "", fmt.Errorf("%w: no main script in package.json, server.js or index.js", ErrUnsupported)
}

func inRelease(dir, p string) (string, error) {
	clean := filepath.Clean(p)
	rel, err := filepath.Rel(filepath.Clean(dir), clean)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("%w: %s is outside the release", ErrNotAllowed, filepath.Base(p))
	}
	return clean, nil
}

func isFile(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.Mode().IsRegular()
}

func isExecutable(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.Mode().IsRegular() && fi.Mode().Perm()&0o111 != 0
}
