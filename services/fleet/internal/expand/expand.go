// Package expand turns typed actions into the deterministic steps a run executes (C8 POST
// /expand, D17). It is pure: the same input always gives the same steps, so the plan hash the
// approver saw is the plan hash the fleet runs. The rules are the expansion table in
// packages/contracts/README.md.
package expand

import (
	"fmt"
	"regexp"
	"sort"
	"strconv"

	c "nexus.local/contracts"
)

// InvalidError marks input that can never expand (HTTP 400 INVALID).
type InvalidError struct {
	Msg     string
	Details map[string]any
}

func (e *InvalidError) Error() string { return "expand: " + e.Msg }

func invalid(format string, a ...any) error {
	return &InvalidError{Msg: fmt.Sprintf(format, a...)}
}

// Input is what the cloud sends to POST /expand, plus the display names of the chosen nodes.
type Input struct {
	Actions      []c.Action
	Placement    c.PlacementChosen
	Services     []c.ServiceSpec
	HealthChecks []c.ServiceHealthChecks
	// NodeNames maps every chosen node ID to its name, used in step labels.
	NodeNames map[string]string
}

// Step defaults from the README (E7.5 for pulls).
const (
	pullTimeoutSec   = 300
	pullAttempts     = 3
	startTimeoutSec  = 60
	startAttempts    = 2
	switchTimeoutSec = 30
	switchAttempts   = 2
	stopTimeoutSec   = 60
	stopAttempts     = 2
	suiteTimeoutSec  = 900
	suiteAttempts    = 1
	checkAttempts    = 1
	checkSlackSec    = 10
	maxSteps         = 999
)

var (
	healthPathRe = regexp.MustCompile(`^/[A-Za-z0-9._~/-]{0,200}$`)
	sha256Re     = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

// DefaultHealthCheck matches DEFAULT_HEALTH_CHECK in packages/contracts/src/context.ts.
func DefaultHealthCheck(path string) c.HealthCheck {
	return c.HealthCheck{Path: path, ExpectStatus: 200, Probes: 4, IntervalSec: 5, TimeoutSec: 2}
}

type builder struct {
	names   map[string]string
	forward []c.Step
	comp    []c.Step
	n       int
}

// Expand returns the forward steps in order (s01, s02, …) followed by the compensations in
// the order of the steps they undo (c03, c05, …).
func Expand(in Input) ([]c.Step, error) {
	if len(in.Actions) != 1 {
		// D20/E4.4: one action per plan. Refusing more keeps two actions from running in
		// parallel with no order between them.
		return nil, invalid("a plan has exactly one action (D20); got %d", len(in.Actions))
	}
	nodes, err := sortedNodes(in.Placement.NodeIDs, in.NodeNames)
	if err != nil {
		return nil, err
	}
	services := make(map[string]c.ServiceSpec, len(in.Services))
	for _, s := range in.Services {
		if _, dup := services[s.Name]; dup {
			return nil, invalid("service %q is listed twice", s.Name)
		}
		services[s.Name] = s
	}
	checks := make(map[string][]c.HealthCheck, len(in.HealthChecks))
	for _, hc := range in.HealthChecks {
		for _, ch := range hc.Checks {
			if err := validCheck(ch); err != nil {
				return nil, err
			}
		}
		checks[hc.Service] = append(checks[hc.Service], hc.Checks...)
	}
	b := &builder{names: in.NodeNames}
	for i, a := range in.Actions {
		var err error
		switch a.Type {
		case "deploy":
			err = b.deploy(i, a, nodes, services, checks)
		case "run_suite":
			err = b.runSuite(i, a, nodes, services)
		case "rollback":
			err = b.rollback(i, a, nodes, services, checks)
		default:
			err = invalid("action %d: unsupported type %q", i, a.Type)
		}
		if err != nil {
			return nil, err
		}
		if b.n > maxSteps {
			return nil, invalid("the plan expands to more than %d steps", maxSteps)
		}
	}
	steps := make([]c.Step, 0, len(b.forward)+len(b.comp))
	steps = append(steps, b.forward...)
	steps = append(steps, b.comp...)
	return steps, nil
}

func sortedNodes(ids []string, names map[string]string) ([]string, error) {
	if len(ids) == 0 {
		return nil, invalid("placement.nodeIds needs at least one node")
	}
	out := append([]string(nil), ids...)
	sort.Strings(out)
	for i, id := range out {
		if i > 0 && out[i-1] == id {
			return nil, invalid("node %s is listed twice", id)
		}
		if names[id] == "" {
			return nil, &InvalidError{Msg: "unknown node " + id, Details: map[string]any{"nodeId": id}}
		}
	}
	return out, nil
}

func validCheck(h c.HealthCheck) error {
	switch {
	case !healthPathRe.MatchString(h.Path):
		// E12.1: a path on the service's own port, never a host, scheme or port.
		return invalid("health check path %q must be a path such as /healthz", h.Path)
	case h.ExpectStatus < 100 || h.ExpectStatus > 599:
		return invalid("health check expectStatus must be 100 to 599")
	case h.Probes < 1 || h.Probes > 10:
		return invalid("health check probes must be 1 to 10")
	case h.IntervalSec < 1 || h.IntervalSec > 60:
		return invalid("health check intervalSec must be 1 to 60")
	case h.TimeoutSec < 1 || h.TimeoutSec > 30:
		return invalid("health check timeoutSec must be 1 to 30")
	}
	return nil
}

func lookupService(services map[string]c.ServiceSpec, name string) (c.ServiceSpec, error) {
	s, ok := services[name]
	if !ok {
		return c.ServiceSpec{}, &InvalidError{Msg: "no service spec for " + name, Details: map[string]any{"service": name}}
	}
	return s, nil
}

func artifactFor(s c.ServiceSpec, version string) (c.Artifact, error) {
	for _, va := range s.Artifacts {
		if va.Version == version {
			a := va.Artifact
			if (a.Type != "tarball" && a.Type != "container") || a.Ref == "" || !sha256Re.MatchString(a.SHA256) {
				return c.Artifact{}, invalid("%s %s has an invalid artifact", s.Name, version)
			}
			return a, nil
		}
	}
	return c.Artifact{}, &InvalidError{
		Msg:     fmt.Sprintf("%s %s has no artifact", s.Name, version),
		Details: map[string]any{"service": s.Name, "version": version},
	}
}

// current is the version a node runs now, or "" when none.
func current(s c.ServiceSpec, node string) string {
	for _, cv := range s.Current {
		if cv.NodeID == node && cv.Version != nil {
			return *cv.Version
		}
	}
	return ""
}

// checksFor returns the health checks for a service, or the default /healthz check. Services
// without a port (suites, scheduled jobs) have nothing to probe.
func checksFor(s c.ServiceSpec, checks map[string][]c.HealthCheck) []c.HealthCheck {
	if s.Port == nil || s.Kind == "scheduled" || s.Kind == "suite" {
		return nil
	}
	if hc := checks[s.Name]; len(hc) > 0 {
		return hc
	}
	return []c.HealthCheck{DefaultHealthCheck("/healthz")}
}

func stepID(prefix byte, n int) string {
	if n < 100 {
		return fmt.Sprintf("%c%02d", prefix, n)
	}
	return fmt.Sprintf("%c%03d", prefix, n)
}

func i64(v int64) *int64 { return &v }

func (b *builder) add(st c.Step) string {
	b.n++
	st.StepID = stepID('s', b.n)
	st.Phase = c.StepPhaseForward
	if st.DependsOn == nil {
		st.DependsOn = []string{}
	}
	b.forward = append(b.forward, st)
	return st.StepID
}

func (b *builder) compensate(forwardID string, st c.Step) {
	n, _ := strconv.Atoi(forwardID[1:])
	st.StepID = stepID('c', n)
	st.Phase = c.StepPhaseCompensate
	st.Compensates = forwardID
	st.DependsOn = []string{}
	b.comp = append(b.comp, st)
}

func (b *builder) pull(ai int, s c.ServiceSpec, v string, art c.Artifact, node string, deps []string) string {
	a := art
	return b.add(c.Step{
		ActionIndex: int64(ai), Kind: c.StepKindPull, NodeID: node, Service: s.Name, Version: v,
		Params:     c.StepParams{Artifact: &a},
		TimeoutSec: pullTimeoutSec, MaxAttempts: pullAttempts, DependsOn: deps, Idempotent: true,
		Label: fmt.Sprintf("Pull %s %s on %s", s.Name, v, b.names[node]),
	})
}

// rollout starts v on one node beside its current version, checks its health, switches the
// node's traffic to it and returns the switch step. Each step that changes something gets its
// compensation; steps that would be no-ops (v already current) get none.
func (b *builder) rollout(ai int, s c.ServiceSpec, v string, art c.Artifact, checks []c.HealthCheck, node string, deps []string) string {
	name := b.names[node]
	cur := current(s, node)
	start := b.start(ai, s, v, art, node, cur, deps)
	last := start
	for _, h := range checks {
		last = b.check(ai, s, v, h, node, []string{last})
	}
	sw := b.add(c.Step{
		ActionIndex: int64(ai), Kind: c.StepKindSwitchTraffic, NodeID: node, Service: s.Name, Version: v,
		Params:     c.StepParams{ToVersion: v, FromVersion: cur, Port: portOf(s)},
		TimeoutSec: switchTimeoutSec, MaxAttempts: switchAttempts,
		DependsOn: []string{last}, Idempotent: true, Label: switchLabel(s.Name, name, cur, v),
	})
	if cur != "" && cur != v {
		b.compensate(sw, c.Step{
			ActionIndex: int64(ai), Kind: c.StepKindSwitchTraffic, NodeID: node, Service: s.Name, Version: cur,
			Params:     c.StepParams{ToVersion: cur, FromVersion: v, Port: portOf(s)},
			TimeoutSec: switchTimeoutSec, MaxAttempts: switchAttempts, Idempotent: true,
			Label: fmt.Sprintf("Undo: switch %s traffic on %s back to %s", s.Name, name, cur),
		})
	}
	return sw
}

func (b *builder) start(ai int, s c.ServiceSpec, v string, art c.Artifact, node, cur string, deps []string) string {
	name := b.names[node]
	a, rt := art, s.Runtime
	label := fmt.Sprintf("Start %s %s on %s", s.Name, v, name)
	if cur != "" && cur != v {
		label = fmt.Sprintf("Start %s %s beside %s on %s", s.Name, v, cur, name)
	}
	id := b.add(c.Step{
		ActionIndex: int64(ai), Kind: c.StepKindStart, NodeID: node, Service: s.Name, Version: v,
		Params:     c.StepParams{Artifact: &a, Runtime: &rt, Port: portOf(s)},
		TimeoutSec: startTimeoutSec, MaxAttempts: startAttempts, DependsOn: deps, Idempotent: true,
		Label: label,
	})
	if cur != v {
		b.compensate(id, c.Step{
			ActionIndex: int64(ai), Kind: c.StepKindStop, NodeID: node, Service: s.Name, Version: v,
			Params:     c.StepParams{StopVersion: v},
			TimeoutSec: stopTimeoutSec, MaxAttempts: stopAttempts, Idempotent: true,
			Label: fmt.Sprintf("Undo: stop %s %s on %s", s.Name, v, name),
		})
	}
	return id
}

func (b *builder) check(ai int, s c.ServiceSpec, v string, h c.HealthCheck, node string, deps []string) string {
	return b.add(c.Step{
		ActionIndex: int64(ai), Kind: c.StepKindHealthCheck, NodeID: node, Service: s.Name, Version: v,
		Params: c.StepParams{
			Path: h.Path, ExpectStatus: i64(h.ExpectStatus), Probes: i64(h.Probes),
			IntervalSec: i64(h.IntervalSec), ProbeTimeoutSec: i64(h.TimeoutSec),
		},
		TimeoutSec:  h.Probes*(h.IntervalSec+h.TimeoutSec) + checkSlackSec,
		MaxAttempts: checkAttempts, DependsOn: deps, Idempotent: true,
		Label: fmt.Sprintf("Check %s %s at %s on %s", s.Name, v, h.Path, b.names[node]),
	})
}

// cleanup stops the old version on every node that ran one, after every switch. A failure
// here is a warning for the orchestrator, not a rollback.
func (b *builder) cleanup(ai int, s c.ServiceSpec, v string, nodes, switches []string) {
	for _, node := range nodes {
		cur := current(s, node)
		if cur == "" || cur == v {
			continue
		}
		b.add(c.Step{
			ActionIndex: int64(ai), Kind: c.StepKindStop, NodeID: node, Service: s.Name, Version: cur,
			Params:     c.StepParams{StopVersion: cur},
			TimeoutSec: stopTimeoutSec, MaxAttempts: stopAttempts,
			DependsOn: append([]string(nil), switches...), Idempotent: true,
			Label: fmt.Sprintf("Stop %s %s on %s", s.Name, cur, b.names[node]),
		})
	}
}

func switchLabel(service, node, cur, v string) string {
	switch cur {
	case "":
		return fmt.Sprintf("Send %s traffic on %s to %s", service, node, v)
	case v:
		return fmt.Sprintf("Keep %s traffic on %s on %s", service, node, v)
	}
	return fmt.Sprintf("Switch %s traffic on %s from %s to %s", service, node, cur, v)
}

func portOf(s c.ServiceSpec) *int64 {
	if s.Port == nil {
		return nil
	}
	return i64(*s.Port)
}

func (b *builder) pullEverywhere(ai int, s c.ServiceSpec, v string, art c.Artifact, nodes []string) []string {
	pulls := make([]string, 0, len(nodes))
	for _, node := range nodes {
		pulls = append(pulls, b.pull(ai, s, v, art, node, nil))
	}
	return pulls
}

func (b *builder) deploy(ai int, a c.Action, nodes []string, services map[string]c.ServiceSpec, checks map[string][]c.HealthCheck) error {
	if a.Service == "" || a.Version == "" {
		return invalid("action %d: deploy needs a service and a version", ai)
	}
	s, err := lookupService(services, a.Service)
	if err != nil {
		return err
	}
	if s.Kind == "suite" {
		return invalid("action %d: %s is a suite; use run_suite", ai, s.Name)
	}
	art, err := artifactFor(s, a.Version)
	if err != nil {
		return err
	}
	hc := checksFor(s, checks)
	switch a.Strategy {
	case c.DeployStrategyCanary:
		pulls := b.pullEverywhere(ai, s, a.Version, art, nodes)
		first := b.rollout(ai, s, a.Version, art, hc, nodes[0], pulls)
		switches := []string{first}
		for _, node := range nodes[1:] {
			switches = append(switches, b.rollout(ai, s, a.Version, art, hc, node, []string{first}))
		}
		b.cleanup(ai, s, a.Version, nodes, switches)
	case c.DeployStrategyBlueGreen:
		pulls := b.pullEverywhere(ai, s, a.Version, art, nodes)
		ready := make([]string, 0, len(nodes))
		for _, node := range nodes {
			last := b.start(ai, s, a.Version, art, node, current(s, node), pulls)
			ready = append(ready, last)
		}
		for i, node := range nodes {
			last := ready[i]
			for _, h := range hc {
				last = b.check(ai, s, a.Version, h, node, []string{last})
			}
			ready[i] = last
		}
		switches := make([]string, 0, len(nodes))
		for _, node := range nodes {
			switches = append(switches, b.switchOnly(ai, s, a.Version, node, ready))
		}
		b.cleanup(ai, s, a.Version, nodes, switches)
	default:
		return invalid("action %d: deploy needs strategy canary or blue_green", ai)
	}
	return nil
}

// switchOnly is the blue-green switch: it waits for every node's health checks.
func (b *builder) switchOnly(ai int, s c.ServiceSpec, v, node string, deps []string) string {
	name := b.names[node]
	cur := current(s, node)
	sw := b.add(c.Step{
		ActionIndex: int64(ai), Kind: c.StepKindSwitchTraffic, NodeID: node, Service: s.Name, Version: v,
		Params:     c.StepParams{ToVersion: v, FromVersion: cur, Port: portOf(s)},
		TimeoutSec: switchTimeoutSec, MaxAttempts: switchAttempts,
		DependsOn: append([]string(nil), deps...), Idempotent: true, Label: switchLabel(s.Name, name, cur, v),
	})
	if cur != "" && cur != v {
		b.compensate(sw, c.Step{
			ActionIndex: int64(ai), Kind: c.StepKindSwitchTraffic, NodeID: node, Service: s.Name, Version: cur,
			Params:     c.StepParams{ToVersion: cur, FromVersion: v, Port: portOf(s)},
			TimeoutSec: switchTimeoutSec, MaxAttempts: switchAttempts, Idempotent: true,
			Label: fmt.Sprintf("Undo: switch %s traffic on %s back to %s", s.Name, name, cur),
		})
	}
	return sw
}

func (b *builder) runSuite(ai int, a c.Action, nodes []string, services map[string]c.ServiceSpec) error {
	if a.Suite == "" || a.Version == "" {
		return invalid("action %d: run_suite needs a suite and a version", ai)
	}
	s, err := lookupService(services, a.Suite)
	if err != nil {
		return err
	}
	if s.Kind != "suite" {
		return invalid("action %d: %s is not a suite", ai, s.Name)
	}
	art, err := artifactFor(s, a.Version)
	if err != nil {
		return err
	}
	node := nodes[0]
	pull := b.pull(ai, s, a.Version, art, node, nil)
	ar, rt := art, s.Runtime
	b.add(c.Step{
		ActionIndex: int64(ai), Kind: c.StepKindRunSuite, NodeID: node, Service: s.Name, Version: a.Version,
		Params:     c.StepParams{Artifact: &ar, Runtime: &rt},
		TimeoutSec: suiteTimeoutSec, MaxAttempts: suiteAttempts, DependsOn: []string{pull}, Idempotent: false,
		Label: fmt.Sprintf("Run %s %s on %s", s.Name, a.Version, b.names[node]),
	})
	return nil
}

func (b *builder) rollback(ai int, a c.Action, nodes []string, services map[string]c.ServiceSpec, checks map[string][]c.HealthCheck) error {
	if a.Service == "" {
		return invalid("action %d: rollback needs a service", ai)
	}
	if a.ToVersion == "" {
		return invalid("action %d: rollback needs toVersion", ai)
	}
	s, err := lookupService(services, a.Service)
	if err != nil {
		return err
	}
	if s.Kind == "suite" {
		return invalid("action %d: %s is a suite and cannot be rolled back", ai, s.Name)
	}
	art, err := artifactFor(s, a.ToVersion)
	if err != nil {
		return err
	}
	hc := checksFor(s, checks)
	pulls := b.pullEverywhere(ai, s, a.ToVersion, art, nodes)
	switches := make([]string, 0, len(nodes))
	for _, node := range nodes {
		switches = append(switches, b.rollout(ai, s, a.ToVersion, art, hc, node, pulls))
	}
	b.cleanup(ai, s, a.ToVersion, nodes, switches)
	return nil
}
