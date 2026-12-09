package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/apierr"
	"nexus.local/fleet/internal/service"
)

const token = "test-service-token-0123456789"

type fake struct {
	calls   []string
	lastArg string
	created bool
	err     error
}

func (f *fake) rec(name, arg string) { f.calls = append(f.calls, name); f.lastArg = arg }
func (f *fake) Ping(context.Context) error {
	f.rec("Ping", "")
	return f.err
}
func (f *fake) ListNodes(_ context.Context, siteID string) (service.NodeList, error) {
	f.rec("ListNodes", siteID)
	return service.NodeList{Items: []c.NodeInfo{}}, f.err
}
func (f *fake) Expand(_ context.Context, raw []byte) (c.ExpandResponse, error) {
	f.rec("Expand", string(raw))
	return c.ExpandResponse{Steps: []c.Step{}}, f.err
}
func (f *fake) CreateRun(_ context.Context, raw []byte) (service.CreateResult, error) {
	f.rec("CreateRun", string(raw))
	return service.CreateResult{Run: c.Run{RunID: "run_1"}, Created: f.created}, f.err
}
func (f *fake) GetRun(_ context.Context, id string) (c.Run, error) {
	f.rec("GetRun", id)
	return c.Run{RunID: id}, f.err
}
func (f *fake) Dispatch(_ context.Context, id string, _ []byte) (c.DispatchResponse, error) {
	f.rec("Dispatch", id)
	return c.DispatchResponse{DispatchID: "dsp_1"}, f.err
}
func (f *fake) StartNow(_ context.Context, id string) (c.Run, error) {
	f.rec("StartNow", id)
	return c.Run{RunID: id}, f.err
}
func (f *fake) CancelRun(_ context.Context, id string, _ []byte) (c.Run, error) {
	f.rec("CancelRun", id)
	return c.Run{RunID: id}, f.err
}
func (f *fake) CloseRun(_ context.Context, id string, _ []byte) (c.Run, error) {
	f.rec("CloseRun", id)
	return c.Run{RunID: id}, f.err
}
func (f *fake) AttachSandbox(_ context.Context, id string, _ []byte) (service.SandboxResponse, error) {
	f.rec("AttachSandbox", id)
	return service.SandboxResponse{Nodes: []c.NodeInfo{}}, f.err
}
func (f *fake) CreateEnrolmentToken(_ context.Context, id string, _ []byte) (c.EnrolmentTokenResponse, error) {
	f.rec("CreateEnrolmentToken", id)
	return c.EnrolmentTokenResponse{Token: "nxe_x"}, f.err
}
func (f *fake) DeleteSite(_ context.Context, id string) error {
	f.rec("DeleteSite", id)
	return f.err
}

func do(t *testing.T, h http.Handler, method, path, auth string, body string, header ...string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if auth != "" {
		req.Header.Set("Authorization", auth)
	}
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func errorCode(t *testing.T, w *httptest.ResponseRecorder) c.ErrorCode {
	t.Helper()
	var body c.ErrorBody
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("not an ErrorBody: %s", w.Body.String())
	}
	return body.Error.Code
}

func quiet() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func TestRoutesAndStatuses(t *testing.T) {
	bearer := "Bearer " + token
	cases := []struct {
		method, path, body string
		created            bool
		status             int
		call, arg          string
	}{
		{"GET", "/fleet/v1/nodes?siteId=site-1", "", false, 200, "ListNodes", "site-1"},
		{"POST", "/fleet/v1/expand", "{}", false, 200, "Expand", "{}"},
		{"POST", "/fleet/v1/runs", "{}", true, 201, "CreateRun", "{}"},
		{"POST", "/fleet/v1/runs", "{}", false, 200, "CreateRun", "{}"},
		{"GET", "/fleet/v1/runs/run_1", "", false, 200, "GetRun", "run_1"},
		{"POST", "/fleet/v1/runs/run_1/dispatch", "{}", false, 202, "Dispatch", "run_1"},
		{"POST", "/fleet/v1/runs/run_1/start-now", "", false, 200, "StartNow", "run_1"},
		{"POST", "/fleet/v1/runs/run_1/cancel", "{}", false, 200, "CancelRun", "run_1"},
		{"POST", "/fleet/v1/runs/run_1/close", "{}", false, 200, "CloseRun", "run_1"},
		{"POST", "/fleet/v1/sites/site-1/sandbox", "{}", false, 200, "AttachSandbox", "site-1"},
		{"POST", "/fleet/v1/sites/site-1/enrolment-tokens", "{}", false, 200, "CreateEnrolmentToken", "site-1"},
		{"DELETE", "/fleet/v1/sites/site-1", "", false, 204, "DeleteSite", "site-1"},
		{"DELETE", "/fleet/v1/sites/ari:cloud:x%2Fy", "", false, 204, "DeleteSite", "ari:cloud:x/y"},
	}
	for _, tc := range cases {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			f := &fake{created: tc.created}
			w := do(t, New(f, token, quiet()), tc.method, tc.path, bearer, tc.body)
			if w.Code != tc.status {
				t.Fatalf("status %d, want %d: %s", w.Code, tc.status, w.Body.String())
			}
			if len(f.calls) != 1 || f.calls[0] != tc.call || f.lastArg != tc.arg {
				t.Errorf("calls %v arg %q", f.calls, f.lastArg)
			}
			if tc.status != 204 && w.Header().Get("Content-Type") != "application/json" {
				t.Errorf("content type %q", w.Header().Get("Content-Type"))
			}
		})
	}
}

func TestAuth(t *testing.T) {
	for name, auth := range map[string]string{
		"missing": "", "wrong": "Bearer test-service-token-0123456780", "prefix only": "Bearer ",
		"basic": "Basic " + token, "token without scheme": token, "longer": "Bearer " + token + "x",
	} {
		t.Run(name, func(t *testing.T) {
			f := &fake{}
			w := do(t, New(f, token, quiet()), "GET", "/fleet/v1/runs/run_1", auth, "")
			if w.Code != http.StatusUnauthorized || errorCode(t, w) != c.ErrorCodeUnauthenticated || len(f.calls) != 0 {
				t.Fatalf("status %d calls %v", w.Code, f.calls)
			}
		})
	}
	w := do(t, New(&fake{}, token, quiet()), "GET", "/healthz", "", "")
	if w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"ok":true}` {
		t.Errorf("healthz %d %s", w.Code, w.Body.String())
	}
	if w := do(t, New(&fake{}, token, quiet()), "GET", "/fleet/v1/healthz", "", ""); w.Code != 200 {
		t.Errorf("/fleet/v1/healthz %d", w.Code)
	}
}

func TestErrors(t *testing.T) {
	bearer := "Bearer " + token
	h := New(&fake{err: apierr.Conflict("plan_hash_mismatch", "the plan hash does not match", map[string]any{"fleetPlanHash": "abc"})}, token, quiet())
	w := do(t, h, "POST", "/fleet/v1/runs", bearer, "{}")
	var body c.ErrorBody
	_ = json.Unmarshal(w.Body.Bytes(), &body)
	if w.Code != 409 || body.Error.Code != c.ErrorCodeConflict || body.Error.Details["reason"] != "plan_hash_mismatch" {
		t.Errorf("conflict: %d %s", w.Code, w.Body.String())
	}
	internal := New(&fake{err: errors.New("pq: password authentication failed for user secret-user")}, token, quiet())
	w = do(t, internal, "GET", "/fleet/v1/runs/run_1", bearer, "")
	if w.Code != 503 || strings.Contains(w.Body.String(), "secret-user") {
		t.Errorf("internal errors must be generic: %d %s", w.Code, w.Body.String())
	}
	cases := []struct {
		name, method, path, body string
		header                   []string
		status                   int
	}{
		{"bad run id", "GET", "/fleet/v1/runs/run%20x", "", nil, 400},
		{"bad site id", "DELETE", "/fleet/v1/sites/site%20x", "", nil, 400},
		{"missing body", "POST", "/fleet/v1/runs", "", nil, 400},
		{"wrong content type", "POST", "/fleet/v1/runs", "{}", []string{"Content-Type", "text/plain"}, 415},
		{"body too large", "POST", "/fleet/v1/runs", `{"x":"` + strings.Repeat("a", 5<<20) + `"}`, nil, 413},
		{"unknown route", "GET", "/fleet/v1/nope", "", nil, 404},
		{"wrong method", "PUT", "/fleet/v1/runs/run_1", "", nil, 405},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := &fake{}
			w := do(t, New(f, token, quiet()), tc.method, tc.path, bearer, tc.body, tc.header...)
			if w.Code != tc.status {
				t.Fatalf("status %d, want %d: %s", w.Code, tc.status, w.Body.String())
			}
			if tc.status != 405 && len(f.calls) != 0 {
				t.Errorf("the service was called: %v", f.calls)
			}
		})
	}
}

func TestAccessLogHasNoSecrets(t *testing.T) {
	var buf bytes.Buffer
	log := slog.New(slog.NewJSONHandler(&buf, nil))
	h := New(&fake{}, token, log)
	do(t, h, "POST", "/fleet/v1/sites/site-1/enrolment-tokens?debug=x", "Bearer "+token, `{"ttlSec":600}`)
	do(t, h, "GET", "/fleet/v1/runs/run_1", "Bearer wrong-token-value-123456", "")
	out := buf.String()
	for _, secret := range []string{token, "wrong-token-value", "ttlSec", "debug=x"} {
		if strings.Contains(out, secret) {
			t.Errorf("access log contains %q: %s", secret, out)
		}
	}
	if !strings.Contains(out, `"route":"POST /fleet/v1/sites/{siteId}/enrolment-tokens"`) {
		t.Errorf("access log lacks the route pattern: %s", out)
	}
}
