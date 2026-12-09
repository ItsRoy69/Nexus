package config

import (
	"strings"
	"testing"
	"time"
)

func devEnv() map[string]string {
	return map[string]string{
		"FLEET_ENV":              "development",
		"FLEET_DATABASE_URL":     "postgres://nexus_fleet:pw@postgres:5432/nexus",
		"FLEET_SERVICE_TOKEN":    "test-service-token-0123456789",
		"RUN_EVENTS_HMAC_SECRET": "test-hmac-secret-0123456789",
		"FLEET_SIGNING_SEED":     "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
		"FLEET_SIGNING_KEY_ID":   "fleet-dev-1",
		"FLEET_NODE_API_URL":     "https://fleet:8443",
		"FLEET_BOOTSTRAP_TOKEN":  "test-bootstrap-token-0123456789",
		"FLEET_SANDBOX_FILE":     "/etc/nexus-fleet/sandbox.json",
	}
}

func load(env map[string]string) (Config, error) {
	return FromEnv(func(k string) string { return env[k] })
}

func TestDevelopmentDefaults(t *testing.T) {
	cfg, err := load(devEnv())
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.Development() || cfg.HTTPAddr != ":8081" || cfg.NodeAddr != ":8443" || cfg.MaxConcurrentRuns != 6 ||
		cfg.SiteMaxConcurrentRuns != 2 || cfg.TickInterval != time.Second || cfg.DataDir != "/var/lib/nexus-fleet" {
		t.Errorf("defaults %+v", cfg)
	}
}

func TestRefusals(t *testing.T) {
	cases := []struct {
		name string
		mut  func(map[string]string)
		msg  string
	}{
		{"default env is production: no CA, bootstrap refused", func(e map[string]string) { delete(e, "FLEET_ENV") }, "FLEET_BOOTSTRAP_TOKEN is for development only"},
		{"production needs a CA", func(e map[string]string) { e["FLEET_ENV"] = "production"; delete(e, "FLEET_BOOTSTRAP_TOKEN") }, "FLEET_CA_CERT_FILE and FLEET_CA_KEY_FILE are required"},
		{"half a CA", func(e map[string]string) { e["FLEET_CA_CERT_FILE"] = "/ca.crt" }, "set both"},
		{"unknown env", func(e map[string]string) { e["FLEET_ENV"] = "prod" }, "FLEET_ENV must be"},
		{"no database", func(e map[string]string) { delete(e, "FLEET_DATABASE_URL") }, "FLEET_DATABASE_URL is required"},
		{"no service token", func(e map[string]string) { delete(e, "FLEET_SERVICE_TOKEN") }, "FLEET_SERVICE_TOKEN is required"},
		{"short service token", func(e map[string]string) { e["FLEET_SERVICE_TOKEN"] = "short" }, "FLEET_SERVICE_TOKEN must be a random value"},
		{"placeholder secret", func(e map[string]string) { e["RUN_EVENTS_HMAC_SECRET"] = "change-me" }, "RUN_EVENTS_HMAC_SECRET must be a random value"},
		{"no HMAC secret", func(e map[string]string) { delete(e, "RUN_EVENTS_HMAC_SECRET") }, "RUN_EVENTS_HMAC_SECRET is required"},
		{"bad seed", func(e map[string]string) { e["FLEET_SIGNING_SEED"] = "not-a-seed" }, "FLEET_SIGNING_SEED"},
		{"no key id", func(e map[string]string) { delete(e, "FLEET_SIGNING_KEY_ID") }, "FLEET_SIGNING_KEY_ID is required"},
		{"plain-http node API", func(e map[string]string) { e["FLEET_NODE_API_URL"] = "http://fleet:8443" }, "FLEET_NODE_API_URL must be an https URL"},
		{"short bootstrap token", func(e map[string]string) { e["FLEET_BOOTSTRAP_TOKEN"] = "short" }, "FLEET_BOOTSTRAP_TOKEN must be a random value"},
		{"bootstrap without sandbox file", func(e map[string]string) { delete(e, "FLEET_SANDBOX_FILE") }, "FLEET_SANDBOX_FILE is required"},
		{"caps out of range", func(e map[string]string) { e["FLEET_MAX_CONCURRENT_RUNS"] = "0" }, "FLEET_MAX_CONCURRENT_RUNS must be"},
		{"tick out of range", func(e map[string]string) { e["FLEET_TICK_MS"] = "5" }, "FLEET_TICK_MS must be"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := devEnv()
			tc.mut(env)
			_, err := load(env)
			if err == nil || !strings.Contains(err.Error(), tc.msg) {
				t.Fatalf("err = %v, want it to mention %q", err, tc.msg)
			}
			for _, k := range []string{"FLEET_SERVICE_TOKEN", "RUN_EVENTS_HMAC_SECRET", "FLEET_BOOTSTRAP_TOKEN", "FLEET_SIGNING_SEED"} {
				if v := env[k]; len(v) >= 16 && strings.Contains(err.Error(), v) {
					t.Errorf("the error leaks %s", k)
				}
			}
		})
	}
}

func TestProductionWithCA(t *testing.T) {
	env := devEnv()
	env["FLEET_ENV"] = "production"
	delete(env, "FLEET_BOOTSTRAP_TOKEN")
	env["FLEET_CA_CERT_FILE"], env["FLEET_CA_KEY_FILE"] = "/run/secrets/ca.crt", "/run/secrets/ca.key"
	env["FLEET_TICK_MS"] = "250"
	cfg, err := load(env)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Development() || cfg.TickInterval != 250*time.Millisecond {
		t.Errorf("%+v", cfg)
	}
}
