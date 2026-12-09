package allow_test

import (
	"strings"
	"testing"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/allow"
)

const valid = `
kinds: [pull, start, health_check, switch_traffic, stop, run_suite, bake]
services: [checkout, payments]
artifactSources: ["http://artifacts:8090/", "registry.example/nexus/"]
managers: [supervised]
runtimes: [node, python, binary, auto]
maxTimeoutSec: 1800
`

func TestParse(t *testing.T) {
	list, err := allow.Parse([]byte(valid))
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Kinds) != 7 || list.MaxTimeoutSec != 1800 || !allow.Contains(list.Services, "payments") {
		t.Fatalf("parsed %+v", list)
	}
}

func TestParseRefuses(t *testing.T) {
	cases := map[string]string{
		"missing key":          strings.Replace(valid, "maxTimeoutSec: 1800", "", 1),
		"unknown key":          valid + "commands: [sh]\n",
		"unknown kind":         strings.Replace(valid, "bake]", "bake, exec]", 1),
		"unknown manager":      strings.Replace(valid, "[supervised]", "[supervised, pm2d]", 1),
		"source with userinfo": strings.Replace(valid, "http://artifacts:8090/", "http://user:pw@artifacts:8090/", 1),
		"zero timeout":         strings.Replace(valid, "1800", "0", 1),
		"bad service name":     strings.Replace(valid, "[checkout, payments]", "[checkout, \"Pay Ments\"]", 1),
		"not yaml":             "kinds: [",
	}
	for name, doc := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := allow.Parse([]byte(doc)); err == nil {
				t.Fatal("accepted")
			}
		})
	}
}

func TestSourceAllowed(t *testing.T) {
	sources := []string{"http://artifacts:8090/", "https://cdn.example/releases/", "registry.example/nexus"}
	tar := func(ref string) contracts.Artifact { return contracts.Artifact{Type: "tarball", Ref: ref} }
	img := func(ref string) contracts.Artifact { return contracts.Artifact{Type: "container", Ref: ref} }
	cases := []struct {
		a    contracts.Artifact
		want bool
	}{
		{tar("http://artifacts:8090/checkout-2.4.tgz"), true},
		{tar("https://cdn.example/releases/checkout/2.4.tgz"), true},
		{tar("https://cdn.example/releases-evil/x.tgz"), false},
		{tar("https://cdn.example/releases/../private/x.tgz"), false},
		{tar("https://cdn.example/releases/%2e%2e/private/x.tgz"), false},
		{tar("http://artifacts:80901/x.tgz"), false},
		{tar("http://artifacts.evil:8090/x.tgz"), false},
		{tar("https://artifacts:8090/x.tgz"), false},
		{tar("http://user@artifacts:8090/x.tgz"), false},
		{tar("http://artifacts:8090/x.tgz?y=1"), false},
		{tar("file:///etc/passwd"), false},
		{img("registry.example/nexus/checkout"), true},
		{img("registry.example/nexus:latest"), true},
		{img("registry.example/nexus-evil/checkout"), false},
		{img("registry.example/nexusx"), false},
	}
	for _, tc := range cases {
		if got := allow.SourceAllowed(sources, tc.a); got != tc.want {
			t.Errorf("SourceAllowed(%s %q) = %v, want %v", tc.a.Type, tc.a.Ref, got, tc.want)
		}
	}
}
