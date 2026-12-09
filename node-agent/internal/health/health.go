// Package health probes a service on its internal port. Only a path is accepted (E12.1): the
// host is always 127.0.0.1, redirects are not followed and no proxy is used.
package health

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"nexus.local/node-agent/internal/verify"
)

// Probe is one probe's answer: status 0 means no answer.
type Probe struct {
	Status    int   `json:"status"`
	LatencyMs int64 `json:"latencyMs"`
}

// Spec is what to probe.
type Spec struct {
	Port         int
	Path         string
	ExpectStatus int
	Probes       int
	Interval     time.Duration
	Timeout      time.Duration
}

// ErrBadPath refuses anything but a path.
var ErrBadPath = errors.New("health check target must be a path")

// Check runs every probe; it passes only when each one returns ExpectStatus.
func Check(ctx context.Context, s Spec) ([]Probe, bool, error) {
	if !verify.ValidPath(s.Path) {
		return nil, false, ErrBadPath
	}
	if s.Port < 1 || s.Port > 65535 {
		return nil, false, errors.New("health check port out of range")
	}
	target := (&url.URL{Scheme: "http", Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(s.Port)), Path: s.Path}).String()
	client := &http.Client{
		Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Timeout:       s.Timeout,
	}
	probes := make([]Probe, 0, s.Probes)
	passed := true
	for i := 0; i < s.Probes; i++ {
		if i > 0 {
			select {
			case <-ctx.Done():
				return probes, false, ctx.Err()
			case <-time.After(s.Interval):
			}
		}
		start := time.Now()
		p := Probe{}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
		if err != nil {
			return probes, false, err
		}
		resp, err := client.Do(req)
		p.LatencyMs = time.Since(start).Milliseconds()
		if err == nil {
			p.Status = resp.StatusCode
			_ = resp.Body.Close()
		}
		if p.Status != s.ExpectStatus {
			passed = false
		}
		probes = append(probes, p)
		if ctx.Err() != nil {
			return probes, false, ctx.Err()
		}
	}
	return probes, passed, nil
}
