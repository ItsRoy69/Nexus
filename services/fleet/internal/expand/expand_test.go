package expand

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"

	c "nexus.local/contracts"
)

var update = flag.Bool("update", false, "rewrite the golden files (review every change by hand)")

const (
	nodeA = "nod_01KEQ000000000000000000E1A" // eu-1-a
	nodeB = "nod_01KEQ000000000000000000E1B" // eu-1-b
	nodeC = "nod_01KEQ000000000000000000N1A" // in-1-a
)

var names = map[string]string{nodeA: "eu-1-a", nodeB: "eu-1-b", nodeC: "in-1-a"}

func strp(s string) *string { return &s }

func art(name, v string) c.VersionArtifact {
	sum := strings.Repeat(string("0123456789abcdef"[len(v)%16]), 64)
	return c.VersionArtifact{Version: v, Artifact: c.Artifact{Type: "tarball", Ref: "http://artifacts:8090/" + name + "-" + v + ".tgz", SHA256: sum}}
}

func checkout(current map[string]*string) c.ServiceSpec {
	port := int64(8080)
	s := c.ServiceSpec{
		Name: "checkout", Kind: "service", Port: &port,
		Runtime:   c.RuntimeSpec{Type: "node", Manager: "systemd"},
		Artifacts: []c.VersionArtifact{art("checkout", "2.2"), art("checkout", "2.3"), art("checkout", "2.4")},
		Current:   []c.NodeCurrentVersion{},
	}
	for _, id := range []string{nodeA, nodeB, nodeC} {
		if v, ok := current[id]; ok {
			s.Current = append(s.Current, c.NodeCurrentVersion{NodeID: id, Version: v})
		}
	}
	return s
}

func regression() c.ServiceSpec {
	return c.ServiceSpec{
		Name: "regression", Kind: "suite", Runtime: c.RuntimeSpec{Type: "binary", Manager: "systemd", Entrypoint: []string{"bin/regression"}},
		Artifacts: []c.VersionArtifact{art("regression", "4.2")}, Current: []c.NodeCurrentVersion{},
	}
}

func reportJob() c.ServiceSpec {
	return c.ServiceSpec{
		Name: "report", Kind: "scheduled", Runtime: c.RuntimeSpec{Type: "python", Manager: "cron", Schedule: "*/15 * * * *"},
		Artifacts: []c.VersionArtifact{art("report", "1.1")},
		Current:   []c.NodeCurrentVersion{{NodeID: nodeA, Version: strp("1.0")}},
	}
}

func deploy(service, version string, strategy c.DeployStrategy) c.Action {
	return c.Action{Type: "deploy", Service: service, Version: version, Environment: "production", Strategy: strategy}
}

type goldenCase struct {
	name string
	in   Input
}

func goldenCases() []goldenCase {
	place := func(ids ...string) c.PlacementChosen {
		return c.PlacementChosen{Region: "eu-1", NodeIDs: ids, NotBefore: "2026-12-08T10:00:00.000Z"}
	}
	mixed := map[string]*string{nodeA: strp("2.3"), nodeB: strp("2.3"), nodeC: nil}
	return []goldenCase{
		{"deploy_canary_three_nodes", Input{
			Actions:   []c.Action{deploy("checkout", "2.4", c.DeployStrategyCanary)},
			Placement: place(nodeC, nodeA, nodeB), Services: []c.ServiceSpec{checkout(mixed)}, NodeNames: names,
		}},
		{"deploy_canary_one_node_already_current", Input{
			Actions:   []c.Action{deploy("checkout", "2.3", c.DeployStrategyCanary)},
			Placement: place(nodeA), Services: []c.ServiceSpec{checkout(mixed)}, NodeNames: names,
		}},
		{"deploy_blue_green_custom_checks", Input{
			Actions:   []c.Action{deploy("checkout", "2.4", c.DeployStrategyBlueGreen)},
			Placement: place(nodeB, nodeA), Services: []c.ServiceSpec{checkout(mixed)}, NodeNames: names,
			HealthChecks: []c.ServiceHealthChecks{{Service: "checkout", Checks: []c.HealthCheck{
				{Path: "/healthz", ExpectStatus: 200, Probes: 3, IntervalSec: 2, TimeoutSec: 1},
				{Path: "/ready", ExpectStatus: 204, Probes: 1, IntervalSec: 1, TimeoutSec: 1},
			}}},
		}},
		{"deploy_scheduled_no_port", Input{
			Actions:   []c.Action{{Type: "deploy", Service: "report", Version: "1.1", Environment: "staging", Strategy: c.DeployStrategyCanary}},
			Placement: place(nodeA, nodeB), Services: []c.ServiceSpec{reportJob()}, NodeNames: names,
		}},
		{"run_suite", Input{
			Actions:   []c.Action{{Type: "run_suite", Suite: "regression", Version: "4.2", Environment: "staging"}},
			Placement: place(nodeB, nodeA), Services: []c.ServiceSpec{regression()}, NodeNames: names,
		}},
		{"rollback", Input{
			Actions:   []c.Action{{Type: "rollback", Service: "checkout", ToVersion: "2.3", Environment: "production"}},
			Placement: place(nodeA, nodeB),
			Services:  []c.ServiceSpec{checkout(map[string]*string{nodeA: strp("2.4"), nodeB: strp("2.4")})}, NodeNames: names,
		}},
	}
}

func marshalSteps(t *testing.T, steps []c.Step) []byte {
	t.Helper()
	b, err := json.MarshalIndent(steps, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	return append(b, '\n')
}

func TestExpandGoldens(t *testing.T) {
	for _, tc := range goldenCases() {
		t.Run(tc.name, func(t *testing.T) {
			steps, err := Expand(tc.in)
			if err != nil {
				t.Fatalf("Expand: %v", err)
			}
			got := marshalSteps(t, steps)
			path := filepath.Join("testdata", tc.name+".json")
			if *update {
				if err := os.WriteFile(path, got, 0o644); err != nil {
					t.Fatal(err)
				}
			}
			want, err := os.ReadFile(path)
			if err != nil {
				t.Fatalf("read golden (run with -update once, then review): %v", err)
			}
			if !bytes.Equal(got, want) {
				t.Errorf("steps differ from %s\n got: %s", path, got)
			}
		})
	}
}

// TestExpandIsDeterministic: node order in the request and repeated calls never change the steps.
func TestExpandIsDeterministic(t *testing.T) {
	for _, tc := range goldenCases() {
		first, err := Expand(tc.in)
		if err != nil {
			t.Fatal(err)
		}
		in := tc.in
		ids := append([]string(nil), in.Placement.NodeIDs...)
		for i, j := 0, len(ids)-1; i < j; i, j = i+1, j-1 {
			ids[i], ids[j] = ids[j], ids[i]
		}
		in.Placement.NodeIDs = ids
		again, err := Expand(in)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(marshalSteps(t, first), marshalSteps(t, again)) {
			t.Errorf("%s: node order changed the expansion", tc.name)
		}
	}
}

// TestExpandInvariants checks the README rules on every golden: numbering, dependencies point
// backwards, compensations pair with forward steps, only run_suite is not idempotent, and the
// plan hashes without fractional numbers (D27).
func TestExpandInvariants(t *testing.T) {
	for _, tc := range goldenCases() {
		steps, err := Expand(tc.in)
		if err != nil {
			t.Fatal(err)
		}
		seen := map[string]c.Step{}
		forwardDone := false
		for i, st := range steps {
			if st.Phase == c.StepPhaseCompensate {
				forwardDone = true
				fw, ok := seen[st.Compensates]
				if !ok || "c"+fw.StepID[1:] != st.StepID || len(st.DependsOn) != 0 {
					t.Errorf("%s: compensation %s does not pair with a forward step", tc.name, st.StepID)
				}
				if fw.Kind == c.StepKindRunSuite || fw.Kind == c.StepKindPull || fw.Kind == c.StepKindHealthCheck {
					t.Errorf("%s: %s should have no compensation", tc.name, fw.Kind)
				}
				continue
			}
			if forwardDone {
				t.Errorf("%s: forward step %s after compensations", tc.name, st.StepID)
			}
			if want := stepID('s', i+1); st.StepID != want {
				t.Errorf("%s: step %d is %s, want %s", tc.name, i, st.StepID, want)
			}
			for _, d := range st.DependsOn {
				if _, ok := seen[d]; !ok {
					t.Errorf("%s: %s depends on %s, which is not earlier", tc.name, st.StepID, d)
				}
			}
			if st.Idempotent == (st.Kind == c.StepKindRunSuite) {
				t.Errorf("%s: %s idempotent=%v", tc.name, st.StepID, st.Idempotent)
			}
			if st.DependsOn == nil || st.Label == "" || st.TimeoutSec <= 0 || st.MaxAttempts <= 0 {
				t.Errorf("%s: %s is incomplete", tc.name, st.StepID)
			}
			seen[st.StepID] = st
		}
		actions, _ := json.Marshal(tc.in.Actions)
		chosen, _ := json.Marshal(tc.in.Placement)
		if _, err := c.PlanHash(actions, steps, chosen); err != nil {
			t.Errorf("%s: plan hash: %v", tc.name, err)
		}
	}
}

func TestExpandDefaults(t *testing.T) {
	steps, err := Expand(goldenCases()[0].in)
	if err != nil {
		t.Fatal(err)
	}
	want := map[c.StepKind][2]int64{
		c.StepKindPull: {300, 3}, c.StepKindStart: {60, 2}, c.StepKindHealthCheck: {4*(5+2) + 10, 1},
		c.StepKindSwitchTraffic: {30, 2}, c.StepKindStop: {60, 2},
	}
	for _, st := range steps {
		if st.Phase != c.StepPhaseForward {
			continue
		}
		if w := want[st.Kind]; st.TimeoutSec != w[0] || st.MaxAttempts != w[1] {
			t.Errorf("%s %s: timeout %d attempts %d, want %v", st.StepID, st.Kind, st.TimeoutSec, st.MaxAttempts, w)
		}
	}
	suite, err := Expand(goldenCases()[4].in)
	if err != nil {
		t.Fatal(err)
	}
	if last := suite[len(suite)-1]; last.Kind != c.StepKindRunSuite || last.TimeoutSec != 900 || last.MaxAttempts != 1 || last.Idempotent {
		t.Errorf("run_suite defaults wrong: %+v", last)
	}
}

func TestExpandRejects(t *testing.T) {
	base := goldenCases()[0].in
	with := func(mut func(*Input)) Input {
		in := base
		in.Actions = append([]c.Action(nil), base.Actions...)
		in.Services = append([]c.ServiceSpec(nil), base.Services...)
		in.Placement.NodeIDs = append([]string(nil), base.Placement.NodeIDs...)
		mut(&in)
		return in
	}
	cases := []struct {
		name    string
		in      Input
		msg     string
		details map[string]any
	}{
		{"no actions", with(func(in *Input) { in.Actions = nil }), "exactly one action", nil},
		{"two actions (D20)", with(func(in *Input) {
			in.Services = append(in.Services, regression())
			in.Actions = append(in.Actions, c.Action{Type: "run_suite", Suite: "regression", Version: "4.2", Environment: "production"})
		}), "exactly one action (D20); got 2", nil},
		{"version without artifact", with(func(in *Input) { in.Actions[0].Version = "9.9" }), "checkout 9.9 has no artifact",
			map[string]any{"service": "checkout", "version": "9.9"}},
		{"bad artifact digest", with(func(in *Input) {
			s := checkout(nil)
			s.Artifacts[2].Artifact.SHA256 = "not-a-digest"
			in.Services = []c.ServiceSpec{s}
		}), "invalid artifact", nil},
		{"unknown node", with(func(in *Input) { in.Placement.NodeIDs = append(in.Placement.NodeIDs, "nod_unknown") }),
			"unknown node nod_unknown", map[string]any{"nodeId": "nod_unknown"}},
		{"duplicate node", with(func(in *Input) { in.Placement.NodeIDs = []string{nodeA, nodeA} }), "listed twice", nil},
		{"no nodes", with(func(in *Input) { in.Placement.NodeIDs = nil }), "at least one node", nil},
		{"unknown service", with(func(in *Input) { in.Actions[0].Service = "ghost" }), "no service spec for ghost",
			map[string]any{"service": "ghost"}},
		{"duplicate service", with(func(in *Input) { in.Services = append(in.Services, in.Services[0]) }), "listed twice", nil},
		{"bad strategy", with(func(in *Input) { in.Actions[0].Strategy = "yolo" }), "strategy canary or blue_green", nil},
		{"unknown action", with(func(in *Input) { in.Actions[0].Type = "restart" }), "unsupported type", nil},
		{"rollback without toVersion", with(func(in *Input) {
			in.Actions = []c.Action{{Type: "rollback", Service: "checkout", Environment: "production"}}
		}), "rollback needs toVersion", nil},
		{"deploy a suite", with(func(in *Input) {
			in.Services = append(in.Services, regression())
			in.Actions = []c.Action{deploy("regression", "4.2", c.DeployStrategyCanary)}
		}), "is a suite", nil},
		{"run_suite on a service", with(func(in *Input) {
			in.Actions = []c.Action{{Type: "run_suite", Suite: "checkout", Version: "2.4", Environment: "staging"}}
		}), "is not a suite", nil},
		{"health check with a host", with(func(in *Input) {
			in.HealthChecks = []c.ServiceHealthChecks{{Service: "checkout", Checks: []c.HealthCheck{
				{Path: "http://evil.example/x", ExpectStatus: 200, Probes: 1, IntervalSec: 1, TimeoutSec: 1}}}}
		}), "must be a path", nil},
		{"health check out of range", with(func(in *Input) {
			in.HealthChecks = []c.ServiceHealthChecks{{Service: "checkout", Checks: []c.HealthCheck{
				{Path: "/healthz", ExpectStatus: 200, Probes: 50, IntervalSec: 1, TimeoutSec: 1}}}}
		}), "probes must be 1 to 10", nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Expand(tc.in)
			var ie *InvalidError
			if !errors.As(err, &ie) {
				t.Fatalf("want InvalidError, got %v", err)
			}
			if !strings.Contains(ie.Msg, tc.msg) {
				t.Errorf("message %q does not contain %q", ie.Msg, tc.msg)
			}
			if tc.details != nil {
				got, _ := json.Marshal(ie.Details)
				want, _ := json.Marshal(tc.details)
				if !bytes.Equal(got, want) {
					t.Errorf("details %s, want %s", got, want)
				}
			}
		})
	}
}
