// Package allow loads the node's local allowlist (/etc/nexus/allow.yaml, contracts.NodeAllowList).
// It is the last word on what this node runs: a job outside it is refused with NOT_ALLOWED.
package allow

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path"
	"regexp"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"
	"nexus.local/contracts"
)

var (
	// Known values (packages/contracts): kinds, process managers and runtime types.
	knownKinds    = []string{"pull", "start", "health_check", "switch_traffic", "stop", "run_suite", "bake"}
	knownManagers = []string{"systemd", "cron", "container", "supervised"}
	knownRuntimes = []string{"auto", "node", "python", "java", "go", "binary", "container"}
	requiredKeys  = []string{"kinds", "services", "artifactSources", "managers", "runtimes", "maxTimeoutSec"}
	serviceName   = regexp.MustCompile(`^[a-z][a-z0-9-]{1,39}$`)
)

// Load reads and validates the allowlist file.
func Load(file string) (contracts.NodeAllowList, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return contracts.NodeAllowList{}, fmt.Errorf("read allowlist: %w", err)
	}
	list, err := Parse(b)
	if err != nil {
		return contracts.NodeAllowList{}, fmt.Errorf("allowlist %s: %w", file, err)
	}
	return list, nil
}

// Parse decodes YAML strictly: every key is required, unknown keys and unknown values are errors,
// so a typo can never widen what the node runs.
func Parse(data []byte) (contracts.NodeAllowList, error) {
	var generic map[string]any
	if err := yaml.Unmarshal(data, &generic); err != nil {
		return contracts.NodeAllowList{}, fmt.Errorf("parse YAML: %w", err)
	}
	if generic == nil {
		return contracts.NodeAllowList{}, errors.New("allowlist is empty")
	}
	for _, k := range requiredKeys {
		if _, ok := generic[k]; !ok {
			return contracts.NodeAllowList{}, fmt.Errorf("missing key %q", k)
		}
	}
	j, err := json.Marshal(generic)
	if err != nil {
		return contracts.NodeAllowList{}, fmt.Errorf("convert allowlist: %w", err)
	}
	var list contracts.NodeAllowList
	dec := json.NewDecoder(bytes.NewReader(j))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&list); err != nil {
		return contracts.NodeAllowList{}, fmt.Errorf("allowlist fields: %w", err)
	}
	if err := Validate(list); err != nil {
		return contracts.NodeAllowList{}, err
	}
	return list, nil
}

// Validate checks every value against the contract's enumerations.
func Validate(list contracts.NodeAllowList) error {
	if list.MaxTimeoutSec < 1 {
		return errors.New("maxTimeoutSec must be at least 1")
	}
	for _, k := range list.Kinds {
		if !slices.Contains(knownKinds, string(k)) {
			return fmt.Errorf("unknown kind %q", k)
		}
	}
	for _, m := range list.Managers {
		if !slices.Contains(knownManagers, m) {
			return fmt.Errorf("unknown manager %q", m)
		}
	}
	for _, r := range list.Runtimes {
		if !slices.Contains(knownRuntimes, r) {
			return fmt.Errorf("unknown runtime %q", r)
		}
	}
	for _, s := range list.Services {
		if !serviceName.MatchString(s) {
			return fmt.Errorf("bad service name %q", s)
		}
	}
	for _, src := range list.ArtifactSources {
		if strings.TrimSpace(src) == "" || strings.ContainsAny(src, " \t\n") {
			return fmt.Errorf("bad artifact source %q", src)
		}
		if strings.Contains(src, "://") {
			u, err := url.Parse(src)
			if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
				return fmt.Errorf("artifact source %q must be an http(s) URL prefix", src)
			}
		}
	}
	return nil
}

// Contains reports whether v is listed.
func Contains(list []string, v string) bool { return slices.Contains(list, v) }

// ContainsKind reports whether kind is listed.
func ContainsKind(list []contracts.StepKind, kind contracts.StepKind) bool {
	return slices.Contains(list, kind)
}

// SourceAllowed reports whether an artifact comes from an allowed source. Tarball URLs must match
// a URL prefix on scheme, host and whole path segments, with no dot segments that could climb out
// of it; image references must match a registry/repository prefix at a "/", ":" or "@" boundary.
func SourceAllowed(sources []string, a contracts.Artifact) bool {
	switch a.Type {
	case "tarball":
		u, err := url.Parse(a.Ref)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" ||
			u.User != nil || u.Fragment != "" || u.RawQuery != "" || u.Opaque != "" {
			return false
		}
		if hasDotSegment(u.Path) {
			return false
		}
		for _, s := range sources {
			if !strings.Contains(s, "://") {
				continue
			}
			su, err := url.Parse(s)
			if err != nil {
				continue
			}
			if u.Scheme == su.Scheme && strings.EqualFold(u.Host, su.Host) && pathWithin(u.Path, su.Path) {
				return true
			}
		}
	case "container":
		ref := a.Ref
		if ref == "" || strings.ContainsAny(ref, " \t\n") || strings.Contains(ref, "://") {
			return false
		}
		for _, s := range sources {
			if strings.Contains(s, "://") {
				continue
			}
			if ref == s || strings.HasPrefix(ref, strings.TrimSuffix(s, "/")+"/") ||
				strings.HasPrefix(ref, s+":") || strings.HasPrefix(ref, s+"@") {
				return true
			}
		}
	}
	return false
}

func hasDotSegment(p string) bool {
	for _, seg := range strings.Split(p, "/") {
		if seg == "." || seg == ".." {
			return true
		}
	}
	return false
}

func pathWithin(p, prefix string) bool {
	if prefix == "" || prefix == "/" {
		return true
	}
	if strings.HasSuffix(prefix, "/") {
		return strings.HasPrefix(p, prefix)
	}
	return p == prefix || strings.HasPrefix(p, prefix+"/") || path.Clean(p) == prefix
}
