// Package traffic points each service's public port on the node at one version (D19). Two
// adapters: embedded (the agent's own reverse proxy) and caddy (Caddy's admin API on localhost).
// Service ports are meant for the private network only; the agent itself opens no control port.
package traffic

import (
	"context"
	"errors"
)

// Route sends a service's public port to one version's internal port on 127.0.0.1.
type Route struct {
	SiteKey      string `json:"siteKey"`
	SiteID       string `json:"siteId"`
	Service      string `json:"service"`
	PublicPort   int    `json:"publicPort"`
	Version      string `json:"version"`
	UpstreamPort int    `json:"upstreamPort"`
}

// Key identifies a route.
func (r Route) Key() string { return r.SiteKey + "/" + r.Service }

// ErrUnconfirmed means the switch may or may not have applied (TRAFFIC_STATE_UNKNOWN).
var ErrUnconfirmed = errors.New("traffic switch could not be confirmed")

// ErrPortInUse means another service already owns the public port.
var ErrPortInUse = errors.New("public port is used by another service")

// Adapter switches and reads routes.
type Adapter interface {
	Name() string
	// Switch points the route's service at its upstream. It returns ErrUnconfirmed (wrapped)
	// when it can't tell whether the change applied.
	Switch(ctx context.Context, r Route) error
	// Current returns the service's route, if any.
	Current(ctx context.Context, siteKey, service string) (Route, bool, error)
	// Remove drops a service's route.
	Remove(ctx context.Context, siteKey, service string) error
}
