package steps

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"sync"

	"nexus.local/node-agent/internal/state"
)

// Record is one version of one site's service that the node started. Env holds only non-secret
// values; secrets are read from the node's secret files each time a process starts.
type Record struct {
	SiteID     string            `json:"siteId"`
	SiteKey    string            `json:"siteKey"`
	Service    string            `json:"service"`
	Version    string            `json:"version"`
	Manager    string            `json:"manager"`
	Runtime    string            `json:"runtime"`
	Instance   string            `json:"instance"`
	Port       int               `json:"port"`
	PublicPort int               `json:"publicPort"`
	Argv       []string          `json:"argv"`
	Env        map[string]string `json:"env"`
	Image      string            `json:"image,omitempty"`
	Schedule   string            `json:"schedule,omitempty"`
	ReleaseDir string            `json:"releaseDir"`
	StartedAt  string            `json:"startedAt"`
}

func recordKey(siteKey, service, version string) string {
	return siteKey + "/" + service + "/" + version
}

// Registry is the saved list of started versions (instances.json).
type Registry struct {
	mu   sync.Mutex
	path string
	recs map[string]Record
}

// OpenRegistry loads the registry; a corrupt file is an error.
func OpenRegistry(path string) (*Registry, error) {
	r := &Registry{path: path, recs: map[string]Record{}}
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return r, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read instances: %w", err)
	}
	var list []Record
	if err := json.Unmarshal(b, &list); err != nil {
		return nil, fmt.Errorf("instances file is corrupt: %w", err)
	}
	for _, rec := range list {
		r.recs[recordKey(rec.SiteKey, rec.Service, rec.Version)] = rec
	}
	return r, nil
}

// Get returns a record.
func (r *Registry) Get(siteKey, service, version string) (Record, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	rec, ok := r.recs[recordKey(siteKey, service, version)]
	return rec, ok
}

// Put saves a record.
func (r *Registry) Put(rec Record) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	k := recordKey(rec.SiteKey, rec.Service, rec.Version)
	old, had := r.recs[k]
	r.recs[k] = rec
	if err := r.saveLocked(); err != nil {
		if had {
			r.recs[k] = old
		} else {
			delete(r.recs, k)
		}
		return err
	}
	return nil
}

// Delete removes a record.
func (r *Registry) Delete(siteKey, service, version string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.recs, recordKey(siteKey, service, version))
	return r.saveLocked()
}

// All lists the records, sorted.
func (r *Registry) All() []Record {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]Record, 0, len(r.recs))
	for _, rec := range r.recs {
		out = append(out, rec)
	}
	sort.Slice(out, func(i, j int) bool {
		return recordKey(out[i].SiteKey, out[i].Service, out[i].Version) < recordKey(out[j].SiteKey, out[j].Service, out[j].Version)
	})
	return out
}

// UsedPorts lists internal ports already given out.
func (r *Registry) UsedPorts() map[int]bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	used := map[int]bool{}
	for _, rec := range r.recs {
		if rec.Port > 0 {
			used[rec.Port] = true
		}
	}
	return used
}

func (r *Registry) saveLocked() error {
	list := make([]Record, 0, len(r.recs))
	for _, rec := range r.recs {
		list = append(list, rec)
	}
	sort.Slice(list, func(i, j int) bool {
		return recordKey(list[i].SiteKey, list[i].Service, list[i].Version) < recordKey(list[j].SiteKey, list[j].Service, list[j].Version)
	})
	b, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	return state.WriteFileAtomic(r.path, b, 0o600)
}
