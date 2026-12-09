// Package nodeapi is the C9 node protocol (node → fleet) under /node/v1, served over TLS 1.3.
// POST /enrol needs only server TLS (the node pins the CA) and a one-time token; every other
// route needs a client certificate issued by the fleet CA whose node is enrolled, not revoked
// and still on that certificate.
package nodeapi

import (
	"context"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/apierr"
	"nexus.local/fleet/internal/httpx"
	"nexus.local/fleet/internal/pki"
	"nexus.local/fleet/internal/service"
)

// Fleet is what the node API needs from the service.
type Fleet interface {
	Enrol(ctx context.Context, raw []byte) (c.EnrolResponse, error)
	AuthenticateNode(ctx context.Context, nodeID, serialHex string) error
	NextJob(ctx context.Context, nodeID string, wait time.Duration) ([]byte, error)
	NodeEvents(ctx context.Context, nodeID, jobID string, raw []byte) error
	Heartbeat(ctx context.Context, nodeID string, raw []byte) (c.HeartbeatResponse, error)
}

// Limits bound enrolment attempts per client address.
type Limits struct {
	EnrolPerMinute int
	MaxClients     int
}

type api struct {
	fleet   Fleet
	log     *slog.Logger
	limiter *limiter
}

// New returns the C9 handler.
func New(fleet Fleet, log *slog.Logger, limits Limits) http.Handler {
	if limits.EnrolPerMinute <= 0 {
		limits.EnrolPerMinute = 10
	}
	if limits.MaxClients <= 0 {
		limits.MaxClients = 10000
	}
	a := &api{fleet: fleet, log: log, limiter: newLimiter(limits.EnrolPerMinute, limits.MaxClients)}
	rt := httpx.NewRouter()
	rt.Handle("GET", "/node/v1/healthz", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		apierr.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
	}))
	rt.Handle("POST", "/node/v1/enrol", http.HandlerFunc(a.enrol))
	rt.Handle("GET", "/node/v1/jobs/next", a.node(a.next))
	rt.Handle("POST", "/node/v1/jobs/{jobId}/events", a.node(a.events))
	rt.Handle("POST", "/node/v1/heartbeat", a.node(a.heartbeat))
	return httpx.Logged(log, "c9", rt.Handler())
}

// node requires a verified client certificate and an enrolled, current, unrevoked node.
func (a *api) node(h func(http.ResponseWriter, *http.Request, string)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS == nil || len(r.TLS.VerifiedChains) == 0 || len(r.TLS.PeerCertificates) == 0 {
			apierr.Write(w, apierr.Unauthenticated("a client certificate issued by the fleet is required"))
			return
		}
		nodeID, serial, err := pki.NodeIdentity(r.TLS.PeerCertificates[0])
		if err != nil {
			apierr.Write(w, apierr.Unauthenticated("the client certificate is not a node identity"))
			return
		}
		if err := a.fleet.AuthenticateNode(r.Context(), nodeID, serial); err != nil {
			if apierr.As(err) != nil {
				a.log.Warn("node refused", "nodeId", nodeID, "route", r.Pattern)
			}
			httpx.Fail(a.log, w, r, err)
			return
		}
		h(w, r, nodeID)
	})
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (a *api) enrol(w http.ResponseWriter, r *http.Request) {
	if r.TLS == nil {
		apierr.Write(w, apierr.Forbidden("enrolment needs TLS"))
		return
	}
	if !a.limiter.allow(clientIP(r), time.Now()) {
		w.Header().Set("Retry-After", "60")
		apierr.Write(w, apierr.RateLimited("too many enrolment attempts; try again in a minute"))
		return
	}
	body, err := httpx.ReadJSON(w, r, false)
	if err == nil {
		var out c.EnrolResponse
		if out, err = a.fleet.Enrol(r.Context(), body); err == nil {
			apierr.WriteJSON(w, http.StatusOK, out)
			return
		}
	}
	if e := apierr.As(err); e != nil && e.Status == http.StatusUnauthorized {
		a.log.Warn("enrolment refused", "remote", clientIP(r))
	}
	httpx.Fail(a.log, w, r, err)
}

func (a *api) next(w http.ResponseWriter, r *http.Request, nodeID string) {
	wait := service.MaxWait
	if v := r.URL.Query().Get("wait"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 || n > int(service.MaxWait/time.Second) {
			apierr.Write(w, apierr.Invalid("wait must be 0 to 25 seconds", nil))
			return
		}
		wait = time.Duration(n) * time.Second
	}
	job, err := a.fleet.NextJob(r.Context(), nodeID, wait)
	if err != nil {
		httpx.Fail(a.log, w, r, err)
		return
	}
	if job == nil {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if _, err := w.Write(job); err != nil {
		a.log.Warn("job delivery write failed; the job will time out", "nodeId", nodeID, "error", err)
	}
}

func (a *api) events(w http.ResponseWriter, r *http.Request, nodeID string) {
	jobID := r.PathValue("jobId")
	if !service.ValidRunID(jobID) {
		apierr.Write(w, apierr.Invalid("jobId is malformed", nil))
		return
	}
	body, err := httpx.ReadJSON(w, r, false)
	if err == nil {
		if err = a.fleet.NodeEvents(r.Context(), nodeID, jobID, body); err == nil {
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}
	httpx.Fail(a.log, w, r, err)
}

func (a *api) heartbeat(w http.ResponseWriter, r *http.Request, nodeID string) {
	body, err := httpx.ReadJSON(w, r, false)
	if err == nil {
		var out c.HeartbeatResponse
		if out, err = a.fleet.Heartbeat(r.Context(), nodeID, body); err == nil {
			apierr.WriteJSON(w, http.StatusOK, out)
			return
		}
	}
	httpx.Fail(a.log, w, r, err)
}

// limiter is a fixed-window counter per client address with a bounded table.
type limiter struct {
	mu      sync.Mutex
	perMin  int
	max     int
	windows map[string]*window
}

type window struct {
	start time.Time
	count int
}

func newLimiter(perMin, max int) *limiter {
	return &limiter{perMin: perMin, max: max, windows: map[string]*window{}}
}

func (l *limiter) allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	w := l.windows[key]
	if w == nil || now.Sub(w.start) >= time.Minute {
		if w == nil && len(l.windows) >= l.max {
			for k, old := range l.windows {
				if now.Sub(old.start) >= time.Minute {
					delete(l.windows, k)
				}
			}
			if len(l.windows) >= l.max {
				return false // fail closed under a flood of addresses
			}
		}
		w = &window{start: now}
		l.windows[key] = w
	}
	if w.count >= l.perMin {
		return false
	}
	w.count++
	return true
}
