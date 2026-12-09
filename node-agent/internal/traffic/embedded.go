package traffic

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"nexus.local/node-agent/internal/state"
)

// SiteHeader picks a site's route when several sites share a service's public port on one node
// (the shared sandbox). The value is the site ID or the node's short site key.
const SiteHeader = "X-Nexus-Site"

// Embedded is the agent's reverse proxy: one listener per public port, serving one service name.
// Sites that share a node can share that port; a request goes to the site named by SiteHeader or
// by a host name that starts with the site key ("<siteKey>.…"), and with one site on the port every
// request goes to it. Upstreams are swapped atomically, and routes are saved so a restarted agent
// serves the same versions.
type Embedded struct {
	Bind      string // address to listen on: 127.0.0.1, or a private-network address
	StateFile string

	mu        sync.Mutex
	listeners map[int]*listener
	routes    map[string]Route // by Route.Key()
}

type listener struct {
	service string
	srv     *http.Server
	table   atomic.Pointer[portTable]
}

// portTable is replaced whole on every change, so a request sees either the old or the new table.
type portTable struct {
	bySite map[string]*url.URL // site key → upstream on 127.0.0.1
	byID   map[string]string   // site ID → site key
}

type upstreamKey struct{}

// NewEmbedded returns an embedded proxy; call Restore to bring back saved routes.
func NewEmbedded(bind, stateFile string) *Embedded {
	return &Embedded{Bind: bind, StateFile: stateFile, listeners: map[int]*listener{}, routes: map[string]Route{}}
}

func (e *Embedded) Name() string { return "embedded" }

// Restore re-opens the saved routes.
func (e *Embedded) Restore(ctx context.Context) error {
	b, err := os.ReadFile(e.StateFile)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("traffic: %w", err)
	}
	var saved []Route
	if err := json.Unmarshal(b, &saved); err != nil {
		return fmt.Errorf("traffic: routes file is corrupt: %w", err)
	}
	var errs []error
	for _, r := range saved {
		if err := e.Switch(ctx, r); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func upstreamURL(port int) *url.URL {
	return &url.URL{Scheme: "http", Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(port))}
}

// Switch points the route's site and service on its public port at its upstream.
func (e *Embedded) Switch(_ context.Context, r Route) error {
	if r.PublicPort < 1 || r.PublicPort > 65535 || r.UpstreamPort < 1 || r.UpstreamPort > 65535 {
		return errors.New("traffic: port out of range")
	}
	if r.SiteKey == "" || r.Service == "" {
		return errors.New("traffic: route needs a site and a service")
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	l, ok := e.listeners[r.PublicPort]
	if ok && l.service != r.Service {
		return fmt.Errorf("%w: %d serves %s", ErrPortInUse, r.PublicPort, l.service)
	}
	if !ok {
		var err error
		if l, err = e.listenLocked(r.PublicPort, r.Service); err != nil {
			return err
		}
	}
	old, had := e.routes[r.Key()]
	e.routes[r.Key()] = r
	e.publishLocked(r.PublicPort)
	if had && old.PublicPort != r.PublicPort {
		e.publishLocked(old.PublicPort)
	}
	if err := e.saveLocked(); err != nil {
		return fmt.Errorf("%w: %v", ErrUnconfirmed, err)
	}
	t := l.table.Load()
	if t == nil || t.bySite[r.SiteKey] == nil || t.bySite[r.SiteKey].Port() != strconv.Itoa(r.UpstreamPort) {
		return ErrUnconfirmed
	}
	return nil
}

// publishLocked rebuilds a port's table from the routes, closing the listener when none is left.
func (e *Embedded) publishLocked(port int) {
	l, ok := e.listeners[port]
	if !ok {
		return
	}
	t := &portTable{bySite: map[string]*url.URL{}, byID: map[string]string{}}
	for _, r := range e.routes {
		if r.PublicPort != port {
			continue
		}
		t.bySite[r.SiteKey] = upstreamURL(r.UpstreamPort)
		if r.SiteID != "" {
			t.byID[r.SiteID] = r.SiteKey
		}
	}
	if len(t.bySite) == 0 {
		e.closeLocked(port)
		return
	}
	l.table.Store(t)
}

func (l *listener) pick(r *http.Request) *url.URL {
	t := l.table.Load()
	if t == nil {
		return nil
	}
	if h := r.Header.Get(SiteHeader); h != "" {
		if u, ok := t.bySite[h]; ok {
			return u
		}
		if k, ok := t.byID[h]; ok {
			return t.bySite[k]
		}
		return nil
	}
	host := r.Host
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	if label, _, ok := strings.Cut(host, "."); ok {
		if u, ok := t.bySite[label]; ok {
			return u
		}
	}
	if len(t.bySite) == 1 {
		for _, u := range t.bySite {
			return u
		}
	}
	return nil
}

func (e *Embedded) listenLocked(port int, service string) (*listener, error) {
	ln, err := net.Listen("tcp", net.JoinHostPort(e.Bind, strconv.Itoa(port)))
	if err != nil {
		return nil, fmt.Errorf("traffic: listen on %d: %w", port, err)
	}
	l := &listener{service: service}
	proxy := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			u, _ := pr.In.Context().Value(upstreamKey{}).(*url.URL)
			pr.SetURL(u)
			pr.SetXForwarded()
		},
		Transport: &http.Transport{Proxy: nil, MaxIdleConnsPerHost: 32, IdleConnTimeout: 30 * time.Second,
			ResponseHeaderTimeout: 60 * time.Second},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "upstream unavailable", http.StatusBadGateway)
		},
	}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u := l.pick(r)
		if u == nil {
			http.Error(w, "several sites share this port; name one with the "+SiteHeader+" header", http.StatusMisdirectedRequest)
			return
		}
		proxy.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), upstreamKey{}, u)))
	})
	l.srv = &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 64 << 10}
	e.listeners[port] = l
	go func() { _ = l.srv.Serve(ln) }()
	return l, nil
}

func (e *Embedded) closeLocked(port int) {
	if l, ok := e.listeners[port]; ok {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = l.srv.Shutdown(ctx)
		cancel()
		delete(e.listeners, port)
	}
}

// Current returns the site's route for the service, confirming the live upstream matches it.
func (e *Embedded) Current(_ context.Context, siteKey, service string) (Route, bool, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	r, ok := e.routes[siteKey+"/"+service]
	if !ok {
		return Route{}, false, nil
	}
	l, ok := e.listeners[r.PublicPort]
	if !ok {
		return Route{}, false, nil
	}
	t := l.table.Load()
	if t == nil || t.bySite[siteKey] == nil || t.bySite[siteKey].Port() != strconv.Itoa(r.UpstreamPort) {
		return r, true, ErrUnconfirmed
	}
	return r, true, nil
}

// Remove drops the site's route for the service, closing the port when no site uses it.
func (e *Embedded) Remove(_ context.Context, siteKey, service string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	r, ok := e.routes[siteKey+"/"+service]
	if !ok {
		return nil
	}
	delete(e.routes, r.Key())
	e.publishLocked(r.PublicPort)
	return e.saveLocked()
}

// Routes lists the routes, sorted.
func (e *Embedded) Routes() []Route {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.sortedLocked()
}

func (e *Embedded) sortedLocked() []Route {
	out := make([]Route, 0, len(e.routes))
	for _, r := range e.routes {
		out = append(out, r)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key() < out[j].Key() })
	return out
}

func (e *Embedded) saveLocked() error {
	if e.StateFile == "" {
		return nil
	}
	b, err := json.Marshal(e.sortedLocked())
	if err != nil {
		return err
	}
	return state.WriteFileAtomic(e.StateFile, b, 0o600)
}

// Close shuts every listener; the saved routes stay for the next start.
func (e *Embedded) Close() {
	e.mu.Lock()
	defer e.mu.Unlock()
	for p := range e.listeners {
		e.closeLocked(p)
	}
}
