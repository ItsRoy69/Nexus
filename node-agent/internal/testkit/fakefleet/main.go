// Command fakefleet serves the fleet's C9 node API from testkit.FakeFleet, so the on-prem
// installer can be tested in a container without the real fleet. Test tooling only: it is
// never built into an image. Each request is logged as "METHOD PATH STATUS" on stderr (never a
// header or body, so never the token).
//
//	fakefleet --addr 127.0.0.1:8443 --token-file token --fingerprint-file ca-fingerprint
package main

import (
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"nexus.local/node-agent/internal/pin"
	"nexus.local/node-agent/internal/testkit"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "fakefleet:", err)
		os.Exit(1)
	}
}

func run() error {
	addr := flag.String("addr", "127.0.0.1:8443", "listen address")
	tokenFile := flag.String("token-file", "", "file holding the one enrolment token to accept")
	fpFile := flag.String("fingerprint-file", "", "where to write the CA fingerprint")
	nodeID := flag.String("node-id", "nod_01JZFAKEFLEET000000000000000", "nodeId to issue")
	flag.Parse()
	b, err := os.ReadFile(*tokenFile)
	if err != nil {
		return err
	}
	if *fpFile == "" {
		return errors.New("--fingerprint-file is required")
	}
	f := testkit.NewFakeFleet(nil, *nodeID, strings.TrimSpace(string(b)))
	f.URL = "https://" + *addr
	if err := os.WriteFile(*fpFile, []byte(pin.Fingerprint(f.CA.Cert)+"\n"), 0o644); err != nil {
		return err
	}
	srv := &http.Server{Addr: *addr, Handler: logged(f), TLSConfig: f.ServerTLS(nil, "127.0.0.1", "localhost"), ReadHeaderTimeout: 10 * time.Second}
	return srv.ListenAndServeTLS("", "")
}

// statusWriter remembers the status a handler wrote.
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

// logged logs each request's method, path and status.
func logged(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sw := &statusWriter{ResponseWriter: w, status: http.StatusOK}
		h.ServeHTTP(sw, r)
		fmt.Fprintf(os.Stderr, "%s %s %d\n", r.Method, r.URL.Path, sw.status)
	})
}
