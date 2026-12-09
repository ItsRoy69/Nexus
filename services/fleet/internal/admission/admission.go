// Package admission decides which open runs may start: one run per lock key (site, service and
// environment, E7.2), at most Caps.PerSite runs per site and Caps.Fleet runs in the fleet at
// once (E7.6), and nothing before its notBefore. Queued runs keep FIFO order, but a run blocked
// by its own lock does not hold back unrelated runs. Plan is pure, so it is tested on its own;
// the service applies its changes in one transaction under an advisory lock.
package admission

import (
	"sort"
	"time"
)

// Run is the admission view of one open run.
type Run struct {
	RunID     string
	SiteID    string
	LockKey   string
	Status    string // queued, scheduled, ready, active or canceling
	HoldsLock bool
	NotBefore *time.Time
	QueuedAt  *time.Time
	CreatedAt time.Time
	Position  *int64
}

// Caps are the concurrency limits.
type Caps struct {
	PerSite int
	Fleet   int
}

// Change is one run's new admission state.
type Change struct {
	RunID     string
	Status    string // ready or queued
	HoldsLock bool
	QueuedAt  *time.Time
	Position  *int64
	// Event is the run event to emit: "run.ready" or "run.queued".
	Event string
}

// Plan returns the changes that bring the open runs up to date at now.
func Plan(runs []Run, caps Caps, now time.Time) []Change {
	held := map[string]bool{}
	perSite := map[string]int{}
	total := 0
	var queued, due []Run
	for _, r := range runs {
		if r.HoldsLock {
			held[r.LockKey] = true
			perSite[r.SiteID]++
			total++
			continue
		}
		switch r.Status {
		case "queued":
			queued = append(queued, r)
		case "scheduled":
			if r.NotBefore == nil || !r.NotBefore.After(now) {
				due = append(due, r)
			}
		}
	}
	sort.SliceStable(queued, func(i, j int) bool {
		a, b := queued[i], queued[j]
		qa, qb := orZero(a.QueuedAt), orZero(b.QueuedAt)
		if !qa.Equal(qb) {
			return qa.Before(qb)
		}
		if !a.CreatedAt.Equal(b.CreatedAt) {
			return a.CreatedAt.Before(b.CreatedAt)
		}
		return a.RunID < b.RunID
	})
	sort.SliceStable(due, func(i, j int) bool {
		a, b := due[i], due[j]
		na, nb := orZero(a.NotBefore), orZero(b.NotBefore)
		if !na.Equal(nb) {
			return na.Before(nb)
		}
		if !a.CreatedAt.Equal(b.CreatedAt) {
			return a.CreatedAt.Before(b.CreatedAt)
		}
		return a.RunID < b.RunID
	})

	var changes []Change
	var waiting []Run
	for _, r := range append(queued, due...) {
		if !held[r.LockKey] && perSite[r.SiteID] < caps.PerSite && total < caps.Fleet {
			held[r.LockKey] = true
			perSite[r.SiteID]++
			total++
			changes = append(changes, Change{RunID: r.RunID, Status: "ready", HoldsLock: true, Event: "run.ready"})
			continue
		}
		waiting = append(waiting, r)
	}
	for i, r := range waiting {
		pos := int64(i + 1)
		if r.Status == "scheduled" {
			at := now
			changes = append(changes, Change{RunID: r.RunID, Status: "queued", QueuedAt: &at, Position: &pos, Event: "run.queued"})
			continue
		}
		if r.Position == nil || *r.Position != pos {
			changes = append(changes, Change{RunID: r.RunID, Status: "queued", QueuedAt: r.QueuedAt, Position: &pos, Event: "run.queued"})
		}
	}
	return changes
}

func orZero(t *time.Time) time.Time {
	if t == nil {
		return time.Time{}
	}
	return *t
}
