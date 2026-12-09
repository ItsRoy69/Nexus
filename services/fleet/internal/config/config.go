// Package config reads the fleet's settings from the environment and refuses unsafe ones.
package config

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"nexus.local/contracts"
)

// Config is everything the fleet needs to start.
type Config struct {
	Env                   string // development, staging or production
	DatabaseURL           string
	HTTPAddr              string
	NodeAddr              string
	ServiceToken          string
	HMACSecret            string
	SigningSeed           string
	SigningKeyID          string
	NodeAPIURL            string
	BootstrapToken        string
	MaxConcurrentRuns     int
	SiteMaxConcurrentRuns int
	DataDir               string
	CACertFile            string
	CAKeyFile             string
	SandboxFile           string
	TickInterval          time.Duration
}

// Development reports whether development-only conveniences may be used.
func (c Config) Development() bool { return c.Env == "development" }

const minSecretLen = 16

// FromEnv reads the configuration from getenv (os.Getenv in production).
func FromEnv(getenv func(string) string) (Config, error) {
	get := func(k, def string) string {
		if v := strings.TrimSpace(getenv(k)); v != "" {
			return v
		}
		return def
	}
	cfg := Config{
		Env:            get("FLEET_ENV", "production"),
		DatabaseURL:    get("FLEET_DATABASE_URL", ""),
		HTTPAddr:       get("FLEET_HTTP_ADDR", ":8081"),
		NodeAddr:       get("FLEET_NODE_ADDR", ":8443"),
		ServiceToken:   get("FLEET_SERVICE_TOKEN", ""),
		HMACSecret:     get("RUN_EVENTS_HMAC_SECRET", ""),
		SigningSeed:    get("FLEET_SIGNING_SEED", ""),
		SigningKeyID:   get("FLEET_SIGNING_KEY_ID", ""),
		NodeAPIURL:     get("FLEET_NODE_API_URL", ""),
		BootstrapToken: get("FLEET_BOOTSTRAP_TOKEN", ""),
		DataDir:        get("FLEET_DATA_DIR", "/var/lib/nexus-fleet"),
		CACertFile:     get("FLEET_CA_CERT_FILE", ""),
		CAKeyFile:      get("FLEET_CA_KEY_FILE", ""),
		SandboxFile:    get("FLEET_SANDBOX_FILE", ""),
		TickInterval:   time.Second,
	}
	var errs []error
	bad := func(format string, a ...any) { errs = append(errs, fmt.Errorf(format, a...)) }

	switch cfg.Env {
	case "development", "staging", "production":
	default:
		bad("FLEET_ENV must be development, staging or production")
	}
	if cfg.DatabaseURL == "" {
		bad("FLEET_DATABASE_URL is required")
	}
	secret := func(name, v string) {
		switch {
		case v == "":
			bad("%s is required", name)
		case len(v) < minSecretLen || strings.EqualFold(v, "change-me"):
			bad("%s must be a random value of at least %d characters", name, minSecretLen)
		}
	}
	secret("FLEET_SERVICE_TOKEN", cfg.ServiceToken)
	secret("RUN_EVENTS_HMAC_SECRET", cfg.HMACSecret)
	if _, err := contracts.PrivateKeyFromSeed(cfg.SigningSeed); err != nil {
		bad("FLEET_SIGNING_SEED must be a base64url 32-byte Ed25519 seed")
	}
	if cfg.SigningKeyID == "" {
		bad("FLEET_SIGNING_KEY_ID is required")
	}
	if u, err := url.Parse(cfg.NodeAPIURL); err != nil || u.Scheme != "https" || u.Host == "" {
		bad("FLEET_NODE_API_URL must be an https URL, such as https://fleet:8443")
	}
	if cfg.BootstrapToken != "" {
		if !cfg.Development() {
			bad("FLEET_BOOTSTRAP_TOKEN is for development only; unset it when FLEET_ENV=%s", cfg.Env)
		}
		secret("FLEET_BOOTSTRAP_TOKEN", cfg.BootstrapToken)
		if cfg.SandboxFile == "" {
			bad("FLEET_SANDBOX_FILE is required with FLEET_BOOTSTRAP_TOKEN")
		}
	}
	if (cfg.CACertFile == "") != (cfg.CAKeyFile == "") {
		bad("set both FLEET_CA_CERT_FILE and FLEET_CA_KEY_FILE, or neither")
	}
	if cfg.CACertFile == "" && !cfg.Development() {
		bad("FLEET_CA_CERT_FILE and FLEET_CA_KEY_FILE are required outside development")
	}
	positive := func(name, def string) int {
		n, err := strconv.Atoi(get(name, def))
		if err != nil || n < 1 || n > 1000 {
			bad("%s must be a whole number from 1 to 1000", name)
			return 1
		}
		return n
	}
	cfg.MaxConcurrentRuns = positive("FLEET_MAX_CONCURRENT_RUNS", "6")
	cfg.SiteMaxConcurrentRuns = positive("FLEET_SITE_MAX_CONCURRENT_RUNS", "2")
	if ms := get("FLEET_TICK_MS", ""); ms != "" {
		n, err := strconv.Atoi(ms)
		if err != nil || n < 50 || n > 60000 {
			bad("FLEET_TICK_MS must be from 50 to 60000")
		} else {
			cfg.TickInterval = time.Duration(n) * time.Millisecond
		}
	}
	if len(errs) > 0 {
		return Config{}, errors.Join(errs...)
	}
	return cfg, nil
}

// FromOS reads the process environment.
func FromOS() (Config, error) { return FromEnv(os.Getenv) }
