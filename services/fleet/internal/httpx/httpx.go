// Package httpx holds the HTTP plumbing shared by the C8 and C9 servers: bounded bodies,
// panic recovery and access logs that never contain bodies, tokens or query strings.
package httpx

import (
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"strings"
	"time"

	"nexus.local/fleet/internal/apierr"
)

// MaxBody is the largest request body either API accepts.
const MaxBody = 4 << 20

// ReadJSON reads a bounded JSON body. An empty body is allowed only when optional.
func ReadJSON(w http.ResponseWriter, r *http.Request, optional bool) ([]byte, error) {
	if ct := r.Header.Get("Content-Type"); ct != "" {
		mt, _, err := mime.ParseMediaType(ct)
		if err != nil || mt != "application/json" {
			return nil, &apierr.Error{Status: http.StatusUnsupportedMediaType, Code: "INVALID", Message: "send application/json"}
		}
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxBody))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			return nil, &apierr.Error{Status: http.StatusRequestEntityTooLarge, Code: "INVALID", Message: "the request body is too large"}
		}
		return nil, apierr.Invalid("could not read the request body", nil)
	}
	if len(body) == 0 && !optional {
		return nil, apierr.Invalid("a JSON body is required", nil)
	}
	return body, nil
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// Logged recovers panics and writes one access-log line per request (method, route pattern,
// status, duration). Paths with IDs are logged as their route pattern only.
func Logged(log *slog.Logger, api string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w}
		defer func() {
			if p := recover(); p != nil {
				log.Error("handler panic", "api", api, "method", r.Method, "route", r.Pattern, "panic", p)
				if sw.status == 0 {
					apierr.Write(sw, apierr.Unavailable("internal error; try again"))
				}
			}
			route := r.Pattern
			if route == "" {
				route = "unmatched"
			}
			level := slog.LevelInfo
			switch {
			case sw.status >= 500:
				level = slog.LevelWarn
			case strings.HasSuffix(route, "/healthz") || strings.HasSuffix(route, "/readyz"):
				level = slog.LevelDebug // container health checks every 10 s would drown the log
			}
			log.Log(r.Context(), level, "request", "api", api, "method", r.Method, "route", route,
				"status", sw.status, "ms", time.Since(start).Milliseconds())
		}()
		next.ServeHTTP(sw, r)
	})
}

// Fail writes err; unexpected errors are logged and answered with a generic 503.
func Fail(log *slog.Logger, w http.ResponseWriter, r *http.Request, err error) {
	if apierr.As(err) == nil {
		log.Error("request failed", "method", r.Method, "route", r.Pattern, "error", err)
	}
	apierr.Write(w, err)
}

// Router registers "METHOD /path" routes and answers other methods on a known path with a 405
// ErrorBody, and unknown paths with a 404 ErrorBody.
type Router struct {
	mux   *http.ServeMux
	paths map[string][]string
}

// NewRouter returns an empty router.
func NewRouter() *Router { return &Router{mux: http.NewServeMux(), paths: map[string][]string{}} }

// Handle registers h for method and path.
func (rt *Router) Handle(method, path string, h http.Handler) {
	rt.mux.Handle(method+" "+path, h)
	if _, seen := rt.paths[path]; !seen {
		rt.mux.HandleFunc(path, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Allow", strings.Join(rt.paths[path], ", "))
			apierr.Write(w, &apierr.Error{Status: http.StatusMethodNotAllowed, Code: "INVALID", Message: "method not allowed"})
		})
	}
	rt.paths[path] = append(rt.paths[path], method)
}

// Handler returns the router with the 404 fallback.
func (rt *Router) Handler() http.Handler {
	rt.mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		apierr.Write(w, apierr.NotFound("no such route"))
	})
	return rt.mux
}
