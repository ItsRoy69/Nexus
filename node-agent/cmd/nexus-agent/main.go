// Command nexus-agent is the NEXUS node agent (C9): it enrols with the fleet, then long-polls for
// signed jobs and runs each one only after checking its signature, node, window, replay and the
// local allowlist. It only dials out.
//
//	nexus-agent enrol [--dev] [--force]   enrol with NEXUS_ENROL_TOKEN and the pinned CA, then exit;
//	                                      --force enrols again with a new key (after a revocation)
//	nexus-agent run [--dev]     enrol when needed, then run jobs until stopped
//	nexus-agent check [--dev]   validate this host and the fleet connection
//	nexus-agent version
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// version is set at build time with -ldflags "-X main.version=…".
var version = "0.1.0-dev"

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	code := run(ctx, os.Args[1:], os.Getenv, os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}

func usage(w io.Writer) {
	fmt.Fprintln(w, "usage: nexus-agent enrol [--force] | run | check | version   [--dev]")
}

// run is the whole command; it stops when ctx ends (SIGINT or SIGTERM in main).
func run(ctx context.Context, args []string, getenv func(string) string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		usage(stderr)
		return 2
	}
	cmd := args[0]
	fs := flag.NewFlagSet(cmd, flag.ContinueOnError)
	fs.SetOutput(stderr)
	dev := fs.Bool("dev", false, "development mode: allows the supervised process manager")
	force := fs.Bool("force", false, "enrol only: enrol again with a new key, even when this node is enrolled")
	if err := fs.Parse(args[1:]); err != nil {
		return 2
	}
	if fs.NArg() > 0 || (*force && cmd != "enrol") {
		usage(stderr)
		return 2
	}
	if cmd == "version" {
		fmt.Fprintln(stdout, version)
		return 0
	}
	pinWait := 120 * time.Second
	if cmd == "check" {
		pinWait = 0
	}
	s, err := loadSettings(ctx, getenv, *dev, pinWait)
	log := slog.New(slog.NewJSONHandler(stderr, &slog.HandlerOptions{Level: s.LogLevel})).With("node", s.NodeName)
	switch cmd {
	case "check":
		return cmdCheck(ctx, s, err, stdout)
	case "enrol", "run":
		if err != nil {
			log.Error("settings are not valid", "error", err.Error())
			return 1
		}
		if s.Dev {
			log.Warn("development mode: the supervised process manager is enabled")
		}
		if cmd == "enrol" {
			err = cmdEnrol(ctx, s, log, stdout, *force)
		} else {
			err = cmdRun(ctx, s, log)
		}
		if err != nil && !errors.Is(err, context.Canceled) {
			log.Error(cmd+" failed", "error", err.Error())
			return 1
		}
		return 0
	default:
		usage(stderr)
		return 2
	}
}
