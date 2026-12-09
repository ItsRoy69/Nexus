// Command nexus-fleet runs the NEXUS fleet: the C8 API for the cloud (plain HTTP on the private
// network, bearer token) and the C9 node API (TLS 1.3, mTLS for everything but enrolment).
//
//	nexus-fleet              run the service (settings from the environment, see internal/config)
//	nexus-fleet healthcheck  exit 0 when the local C8 /healthz answers (for container health checks)
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"nexus.local/contracts"
	"nexus.local/fleet/internal/admission"
	"nexus.local/fleet/internal/clock"
	"nexus.local/fleet/internal/config"
	"nexus.local/fleet/internal/httpapi"
	"nexus.local/fleet/internal/nodeapi"
	"nexus.local/fleet/internal/pki"
	"nexus.local/fleet/internal/service"
	"nexus.local/fleet/internal/store"
	"nexus.local/fleet/internal/webhook"
)

// Enrolled nodes start with the same power and cost figures as the sandbox nodes
// (deploy/fleet/sandbox.json); C8 has no call to set them per node yet.
var enrolledDefaults = service.NodeDefaults{
	Power:       contracts.NodePower{IdleW: 35, MaxW: 120},
	CostPerHour: contracts.Money{Amount: 0.05, Currency: "USD"},
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		os.Exit(healthcheck())
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if err := run(log); err != nil {
		log.Error("fleet stopped", "error", err)
		os.Exit(1)
	}
}

func healthcheck() int {
	addr := os.Getenv("FLEET_HTTP_ADDR")
	if addr == "" {
		addr = ":8081"
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return 1
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get("http://" + net.JoinHostPort(host, port) + "/healthz")
	if err != nil {
		return 1
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}

func run(log *slog.Logger) error {
	cfg, err := config.FromOS()
	if err != nil {
		return fmt.Errorf("configuration: %w", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	pool, err := store.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return fmt.Errorf("database: %w", err)
	}
	defer pool.Close()
	applied, err := store.Migrate(ctx, pool)
	if err != nil {
		return fmt.Errorf("migrations: %w", err)
	}
	log.Info("migrations checked", "applied", applied)

	key, err := contracts.PrivateKeyFromSeed(cfg.SigningSeed)
	if err != nil {
		return errors.New("FLEET_SIGNING_SEED is not a valid seed")
	}
	clk := clock.Real{}
	ca, generated, err := pki.LoadOrCreate(pki.Options{
		CertFile: cfg.CACertFile, KeyFile: cfg.CAKeyFile, DataDir: cfg.DataDir,
		AllowGenerate: cfg.Development(), Now: clk.Now(),
	})
	if err != nil {
		return fmt.Errorf("certificate authority: %w", err)
	}
	if generated {
		log.Warn("generated a development CA; set FLEET_CA_CERT_FILE and FLEET_CA_KEY_FILE outside development",
			"fingerprint", ca.Fingerprint())
	}
	if err := ca.Publish(filepath.Join(cfg.DataDir, "public")); err != nil {
		log.Warn("could not publish the CA fingerprint; nodes need NEXUS_CA_FINGERPRINT", "error", err)
	}
	var sandbox []service.SandboxNode
	if cfg.SandboxFile != "" {
		if sandbox, err = service.LoadSandbox(cfg.SandboxFile); err != nil {
			return err
		}
	}
	hosts := []string{"fleet", "localhost", "127.0.0.1", "::1"}
	if u, err := url.Parse(cfg.NodeAPIURL); err == nil && u.Hostname() != "" {
		hosts = append(hosts, u.Hostname())
	}
	certs, err := ca.NewServerCerts(hosts, clk.Now)
	if err != nil {
		return fmt.Errorf("node API certificate: %w", err)
	}

	svc := service.New(service.Options{
		Pool: pool, Clock: clk, Logger: log, SigningKey: key, KeyID: cfg.SigningKeyID, CA: ca,
		Caps:       admission.Caps{PerSite: cfg.SiteMaxConcurrentRuns, Fleet: cfg.MaxConcurrentRuns},
		NodeAPIURL: cfg.NodeAPIURL, BootstrapToken: cfg.BootstrapToken, Sandbox: sandbox,
		Sender: webhook.NewSender(cfg.HMACSecret, 10*time.Second), NodeDefaults: enrolledDefaults,
	})

	errorLog := slog.NewLogLogger(log.Handler(), slog.LevelWarn)
	c8 := &http.Server{
		Addr: cfg.HTTPAddr, Handler: httpapi.New(svc, cfg.ServiceToken, log),
		ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 30 * time.Second,
		IdleTimeout: 120 * time.Second, MaxHeaderBytes: 64 << 10, ErrorLog: errorLog,
	}
	c9 := &http.Server{
		Addr: cfg.NodeAddr, Handler: nodeapi.New(svc, log, nodeapi.Limits{}), TLSConfig: ca.ServerTLSConfig(certs),
		ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second,
		WriteTimeout: service.MaxWait + 20*time.Second, IdleTimeout: 120 * time.Second,
		MaxHeaderBytes: 64 << 10, ErrorLog: errorLog,
	}

	bg, cancelBg := context.WithCancel(context.Background())
	done := make(chan struct{}, 2)
	go func() { svc.RunMonitor(bg, cfg.TickInterval); done <- struct{}{} }()
	go func() { svc.RunDeliverer(bg); done <- struct{}{} }()

	errc := make(chan error, 2)
	go func() { errc <- c8.ListenAndServe() }()
	go func() { errc <- c9.ListenAndServeTLS("", "") }()
	log.Info("fleet started", "env", cfg.Env, "c8", cfg.HTTPAddr, "c9", cfg.NodeAddr,
		"caFingerprint", ca.Fingerprint(), "sandboxNodes", len(sandbox), "bootstrap", cfg.BootstrapToken != "")

	var runErr error
	select {
	case <-ctx.Done():
		log.Info("shutting down")
	case err := <-errc:
		if !errors.Is(err, http.ErrServerClosed) {
			runErr = fmt.Errorf("server: %w", err)
		}
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = c8.Shutdown(shutdownCtx)
	_ = c9.Shutdown(shutdownCtx)
	cancelBg()
	<-done
	<-done
	return runErr
}
