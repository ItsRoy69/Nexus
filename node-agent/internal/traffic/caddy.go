package traffic

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Caddy drives a local Caddy through its admin API. Each service is an HTTP server
// "nexus-<site>-<service>" listening on the public port, with one route whose @id is the same
// name; a switch replaces that route's upstreams and reads them back to confirm. It is meant for
// enrolled nodes, which belong to one site; shared sandbox nodes use the embedded proxy.
type Caddy struct {
	Admin *url.URL
	HTTP  *http.Client
}

// NewCaddy refuses an admin API that is not on the loopback interface.
func NewCaddy(admin string) (*Caddy, error) {
	u, err := url.Parse(admin)
	if err != nil || u.Scheme != "http" {
		return nil, errors.New("caddy admin URL must be http://127.0.0.1:<port>")
	}
	ip := net.ParseIP(u.Hostname())
	if u.Hostname() != "localhost" && (ip == nil || !ip.IsLoopback()) {
		return nil, errors.New("caddy admin API must be on localhost")
	}
	return &Caddy{Admin: u, HTTP: &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}}, nil
}

func (c *Caddy) Name() string { return "caddy" }

// RouteID is the Caddy @id (and server name) of a service.
func RouteID(siteKey, service string) string { return "nexus-" + siteKey + "-" + service }

func (c *Caddy) do(ctx context.Context, method, path string, body any) (int, []byte, error) {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimSuffix(c.Admin.String(), "/")+path, rd)
	if err != nil {
		return 0, nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, b, nil
}

func missing(status int, body []byte) bool {
	return status == http.StatusNotFound || (status == http.StatusOK && strings.TrimSpace(string(body)) == "null")
}

func dial(port int) string { return "127.0.0.1:" + strconv.Itoa(port) }

// Switch creates the service's server the first time, otherwise replaces its upstreams.
func (c *Caddy) Switch(ctx context.Context, r Route) error {
	id := RouteID(r.SiteKey, r.Service)
	ups := []map[string]string{{"dial": dial(r.UpstreamPort)}}
	status, body, err := c.do(ctx, http.MethodPatch, "/id/"+id+"/handle/0/upstreams", ups)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrUnconfirmed, err)
	}
	switch {
	case status >= 200 && status < 300:
	case missing(status, body) || status == http.StatusBadRequest:
		if err := c.create(ctx, id, r); err != nil {
			return err
		}
	default:
		return fmt.Errorf("traffic: caddy answered %d", status)
	}
	got, ok, err := c.read(ctx, id)
	if err != nil || !ok || got != dial(r.UpstreamPort) {
		return ErrUnconfirmed
	}
	return nil
}

func (c *Caddy) create(ctx context.Context, id string, r Route) error {
	server := map[string]any{
		"listen": []string{":" + strconv.Itoa(r.PublicPort)},
		"routes": []any{map[string]any{
			"@id":    id,
			"handle": []any{map[string]any{"handler": "reverse_proxy", "upstreams": []map[string]string{{"dial": dial(r.UpstreamPort)}}}},
		}},
	}
	// Find the deepest part of the config that exists and add the missing remainder under it,
	// so nothing that is already there is replaced.
	levels := []struct {
		parent, key string
		body        any
	}{
		{"/config/apps/http/servers", id, server},
		{"/config/apps/http", "servers", map[string]any{id: server}},
		{"/config/apps", "http", map[string]any{"servers": map[string]any{id: server}}},
		{"/config", "apps", map[string]any{"http": map[string]any{"servers": map[string]any{id: server}}}},
	}
	for _, lv := range levels {
		status, body, err := c.do(ctx, http.MethodGet, lv.parent, nil)
		if err != nil {
			return fmt.Errorf("traffic: caddy: %w", err)
		}
		if missing(status, body) {
			continue
		}
		status, _, err = c.do(ctx, http.MethodPost, lv.parent+"/"+lv.key, lv.body)
		if err != nil {
			return fmt.Errorf("%w: %v", ErrUnconfirmed, err)
		}
		if status < 200 || status >= 300 {
			return fmt.Errorf("traffic: caddy refused the new server (%d)", status)
		}
		return nil
	}
	status, _, err := c.do(ctx, http.MethodPost, "/config/", map[string]any{"apps": levels[3].body})
	if err != nil {
		return fmt.Errorf("%w: %v", ErrUnconfirmed, err)
	}
	if status < 200 || status >= 300 {
		return fmt.Errorf("traffic: caddy refused the new config (%d)", status)
	}
	return nil
}

func (c *Caddy) read(ctx context.Context, id string) (string, bool, error) {
	status, body, err := c.do(ctx, http.MethodGet, "/id/"+id+"/handle/0/upstreams/0/dial", nil)
	if err != nil {
		return "", false, err
	}
	if missing(status, body) {
		return "", false, nil
	}
	if status != http.StatusOK {
		return "", false, fmt.Errorf("caddy answered %d", status)
	}
	var d string
	if err := json.Unmarshal(body, &d); err != nil {
		return "", false, err
	}
	return d, true, nil
}

// Current reads the service's upstream back from Caddy.
func (c *Caddy) Current(ctx context.Context, siteKey, service string) (Route, bool, error) {
	d, ok, err := c.read(ctx, RouteID(siteKey, service))
	if err != nil || !ok {
		return Route{}, false, err
	}
	_, p, _ := net.SplitHostPort(d)
	port, _ := strconv.Atoi(p)
	return Route{SiteKey: siteKey, Service: service, UpstreamPort: port}, true, nil
}

// Remove deletes the service's server.
func (c *Caddy) Remove(ctx context.Context, siteKey, service string) error {
	status, body, err := c.do(ctx, http.MethodDelete, "/config/apps/http/servers/"+RouteID(siteKey, service), nil)
	if err != nil {
		return err
	}
	if status >= 300 && !missing(status, body) {
		return fmt.Errorf("caddy answered %d", status)
	}
	return nil
}
