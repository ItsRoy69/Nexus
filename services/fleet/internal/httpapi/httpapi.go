// Package httpapi is the C8 fleet API (cloud → fleet) under /fleet/v1, authenticated with the
// shared service token (Authorization: Bearer, compared in constant time).
package httpapi

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"log/slog"
	"net/http"
	"strings"
	"time"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/apierr"
	"nexus.local/fleet/internal/httpx"
	"nexus.local/fleet/internal/service"
)

// Fleet is what the API needs from the service.
type Fleet interface {
	Ping(ctx context.Context) error
	ListNodes(ctx context.Context, siteID string) (service.NodeList, error)
	Expand(ctx context.Context, raw []byte) (c.ExpandResponse, error)
	CreateRun(ctx context.Context, raw []byte) (service.CreateResult, error)
	GetRun(ctx context.Context, runID string) (c.Run, error)
	Dispatch(ctx context.Context, runID string, raw []byte) (c.DispatchResponse, error)
	StartNow(ctx context.Context, runID string) (c.Run, error)
	CancelRun(ctx context.Context, runID string, raw []byte) (c.Run, error)
	CloseRun(ctx context.Context, runID string, raw []byte) (c.Run, error)
	AttachSandbox(ctx context.Context, siteID string, raw []byte) (service.SandboxResponse, error)
	CreateEnrolmentToken(ctx context.Context, siteID string, raw []byte) (c.EnrolmentTokenResponse, error)
	DeleteSite(ctx context.Context, siteID string) error
}

type api struct {
	fleet     Fleet
	log       *slog.Logger
	tokenHash [32]byte
}

// New returns the C8 handler. token must be non-empty (config refuses to start without it).
func New(fleet Fleet, token string, log *slog.Logger) http.Handler {
	a := &api{fleet: fleet, log: log, tokenHash: sha256.Sum256([]byte(token))}
	rt := httpx.NewRouter()
	rt.Handle("GET", "/healthz", http.HandlerFunc(a.healthz))
	rt.Handle("GET", "/fleet/v1/healthz", http.HandlerFunc(a.healthz))
	rt.Handle("GET", "/fleet/v1/readyz", http.HandlerFunc(a.readyz))
	rt.Handle("GET", "/fleet/v1/nodes", a.auth(a.listNodes))
	rt.Handle("POST", "/fleet/v1/expand", a.auth(a.expand))
	rt.Handle("POST", "/fleet/v1/runs", a.auth(a.createRun))
	rt.Handle("GET", "/fleet/v1/runs/{runId}", a.auth(a.getRun))
	rt.Handle("POST", "/fleet/v1/runs/{runId}/dispatch", a.auth(a.dispatch))
	rt.Handle("POST", "/fleet/v1/runs/{runId}/start-now", a.auth(a.startNow))
	rt.Handle("POST", "/fleet/v1/runs/{runId}/cancel", a.auth(a.cancel))
	rt.Handle("POST", "/fleet/v1/runs/{runId}/close", a.auth(a.close))
	rt.Handle("POST", "/fleet/v1/sites/{siteId}/sandbox", a.auth(a.sandbox))
	rt.Handle("POST", "/fleet/v1/sites/{siteId}/enrolment-tokens", a.auth(a.enrolmentToken))
	rt.Handle("DELETE", "/fleet/v1/sites/{siteId}", a.auth(a.deleteSite))
	return httpx.Logged(log, "c8", rt.Handler())
}

// auth checks the bearer token. Hashing both sides first keeps the comparison constant-time
// regardless of length.
func (a *api) auth(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		sum := sha256.Sum256([]byte(got))
		if !ok || got == "" || subtle.ConstantTimeCompare(sum[:], a.tokenHash[:]) != 1 {
			w.Header().Set("WWW-Authenticate", `Bearer realm="nexus-fleet"`)
			apierr.Write(w, apierr.Unauthenticated("a valid service token is required"))
			return
		}
		h(w, r)
	})
}

func (a *api) fail(w http.ResponseWriter, r *http.Request, err error) { httpx.Fail(a.log, w, r, err) }

func (a *api) healthz(w http.ResponseWriter, _ *http.Request) {
	apierr.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *api) readyz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := a.fleet.Ping(ctx); err != nil {
		a.log.Warn("readiness check failed", "error", err)
		apierr.Write(w, apierr.Unavailable("the database is not reachable"))
		return
	}
	apierr.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func runID(r *http.Request) (string, error) {
	id := r.PathValue("runId")
	if !service.ValidRunID(id) {
		return "", apierr.Invalid("runId is malformed", nil)
	}
	return id, nil
}

func siteID(r *http.Request) (string, error) {
	id := r.PathValue("siteId")
	if !service.ValidSiteID(id) {
		return "", apierr.Invalid("siteId is malformed", nil)
	}
	return id, nil
}

func (a *api) listNodes(w http.ResponseWriter, r *http.Request) {
	out, err := a.fleet.ListNodes(r.Context(), r.URL.Query().Get("siteId"))
	if err != nil {
		a.fail(w, r, err)
		return
	}
	apierr.WriteJSON(w, http.StatusOK, out)
}

func (a *api) expand(w http.ResponseWriter, r *http.Request) {
	body, err := httpx.ReadJSON(w, r, false)
	if err == nil {
		var out c.ExpandResponse
		if out, err = a.fleet.Expand(r.Context(), body); err == nil {
			apierr.WriteJSON(w, http.StatusOK, out)
			return
		}
	}
	a.fail(w, r, err)
}

func (a *api) createRun(w http.ResponseWriter, r *http.Request) {
	body, err := httpx.ReadJSON(w, r, false)
	if err == nil {
		var out service.CreateResult
		if out, err = a.fleet.CreateRun(r.Context(), body); err == nil {
			status := http.StatusOK
			if out.Created {
				status = http.StatusCreated
			}
			apierr.WriteJSON(w, status, out.Run)
			return
		}
	}
	a.fail(w, r, err)
}

func (a *api) getRun(w http.ResponseWriter, r *http.Request) {
	id, err := runID(r)
	if err == nil {
		var out c.Run
		if out, err = a.fleet.GetRun(r.Context(), id); err == nil {
			apierr.WriteJSON(w, http.StatusOK, out)
			return
		}
	}
	a.fail(w, r, err)
}

func (a *api) dispatch(w http.ResponseWriter, r *http.Request) {
	id, err := runID(r)
	var body []byte
	if err == nil {
		body, err = httpx.ReadJSON(w, r, false)
	}
	if err == nil {
		var out c.DispatchResponse
		if out, err = a.fleet.Dispatch(r.Context(), id, body); err == nil {
			apierr.WriteJSON(w, http.StatusAccepted, out)
			return
		}
	}
	a.fail(w, r, err)
}

func (a *api) startNow(w http.ResponseWriter, r *http.Request) {
	id, err := runID(r)
	if err == nil {
		_, err = httpx.ReadJSON(w, r, true)
	}
	if err == nil {
		var out c.Run
		if out, err = a.fleet.StartNow(r.Context(), id); err == nil {
			apierr.WriteJSON(w, http.StatusOK, out)
			return
		}
	}
	a.fail(w, r, err)
}

func (a *api) runWithBody(w http.ResponseWriter, r *http.Request, fn func(context.Context, string, []byte) (c.Run, error)) {
	id, err := runID(r)
	var body []byte
	if err == nil {
		body, err = httpx.ReadJSON(w, r, false)
	}
	if err == nil {
		var out c.Run
		if out, err = fn(r.Context(), id, body); err == nil {
			apierr.WriteJSON(w, http.StatusOK, out)
			return
		}
	}
	a.fail(w, r, err)
}

func (a *api) cancel(w http.ResponseWriter, r *http.Request) { a.runWithBody(w, r, a.fleet.CancelRun) }
func (a *api) close(w http.ResponseWriter, r *http.Request)  { a.runWithBody(w, r, a.fleet.CloseRun) }

func (a *api) sandbox(w http.ResponseWriter, r *http.Request) {
	id, err := siteID(r)
	var body []byte
	if err == nil {
		body, err = httpx.ReadJSON(w, r, false)
	}
	if err == nil {
		var out service.SandboxResponse
		if out, err = a.fleet.AttachSandbox(r.Context(), id, body); err == nil {
			apierr.WriteJSON(w, http.StatusOK, out)
			return
		}
	}
	a.fail(w, r, err)
}

func (a *api) enrolmentToken(w http.ResponseWriter, r *http.Request) {
	id, err := siteID(r)
	var body []byte
	if err == nil {
		body, err = httpx.ReadJSON(w, r, false)
	}
	if err == nil {
		var out c.EnrolmentTokenResponse
		if out, err = a.fleet.CreateEnrolmentToken(r.Context(), id, body); err == nil {
			apierr.WriteJSON(w, http.StatusOK, out)
			return
		}
	}
	a.fail(w, r, err)
}

func (a *api) deleteSite(w http.ResponseWriter, r *http.Request) {
	id, err := siteID(r)
	if err == nil {
		if err = a.fleet.DeleteSite(r.Context(), id); err == nil {
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}
	a.fail(w, r, err)
}
