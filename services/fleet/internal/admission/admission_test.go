package admission

import (
	"reflect"
	"testing"
	"time"
)

var now = time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)

func at(min int) *time.Time { t := now.Add(time.Duration(min) * time.Minute); return &t }
func pos(n int64) *int64    { return &n }

type outcome struct {
	status string
	pos    int64
	event  string
}

func summarize(ch []Change) map[string]outcome {
	out := map[string]outcome{}
	for _, c := range ch {
		var p int64
		if c.Position != nil {
			p = *c.Position
		}
		out[c.RunID] = outcome{c.Status, p, c.Event}
	}
	return out
}

func TestPlan(t *testing.T) {
	caps := Caps{PerSite: 2, Fleet: 3}
	cases := []struct {
		name string
		runs []Run
		caps Caps
		want map[string]outcome
	}{
		{
			name: "free lock: ready",
			runs: []Run{{RunID: "r1", SiteID: "s1", LockKey: "s1/checkout/production", Status: "scheduled", NotBefore: at(0), CreatedAt: now}},
			want: map[string]outcome{"r1": {"ready", 0, "run.ready"}},
		},
		{
			name: "held lock: queued at position 1 (E7.2)",
			runs: []Run{
				{RunID: "r1", SiteID: "s1", LockKey: "s1/checkout/production", Status: "active", HoldsLock: true, CreatedAt: now},
				{RunID: "r2", SiteID: "s1", LockKey: "s1/checkout/production", Status: "scheduled", NotBefore: at(0), CreatedAt: now},
			},
			want: map[string]outcome{"r2": {"queued", 1, "run.queued"}},
		},
		{
			name: "same service, other environment: independent",
			runs: []Run{
				{RunID: "r1", SiteID: "s1", LockKey: "s1/checkout/production", Status: "active", HoldsLock: true, CreatedAt: now},
				{RunID: "r2", SiteID: "s1", LockKey: "s1/checkout/staging", Status: "scheduled", CreatedAt: now},
			},
			want: map[string]outcome{"r2": {"ready", 0, "run.ready"}},
		},
		{
			name: "per-site cap (E7.6)",
			runs: []Run{
				{RunID: "r1", SiteID: "s1", LockKey: "s1/a/production", Status: "active", HoldsLock: true, CreatedAt: now},
				{RunID: "r2", SiteID: "s1", LockKey: "s1/b/production", Status: "ready", HoldsLock: true, CreatedAt: now},
				{RunID: "r3", SiteID: "s1", LockKey: "s1/c/production", Status: "scheduled", CreatedAt: now},
				{RunID: "r4", SiteID: "s2", LockKey: "s2/c/production", Status: "scheduled", CreatedAt: now},
			},
			want: map[string]outcome{"r3": {"queued", 1, "run.queued"}, "r4": {"ready", 0, "run.ready"}},
		},
		{
			name: "fleet cap (E7.6)",
			caps: Caps{PerSite: 5, Fleet: 1},
			runs: []Run{
				{RunID: "r1", SiteID: "s1", LockKey: "s1/a/production", Status: "canceling", HoldsLock: true, CreatedAt: now},
				{RunID: "r2", SiteID: "s2", LockKey: "s2/a/production", Status: "scheduled", CreatedAt: now},
			},
			want: map[string]outcome{"r2": {"queued", 1, "run.queued"}},
		},
		{
			name: "future notBefore stays scheduled",
			runs: []Run{{RunID: "r1", SiteID: "s1", LockKey: "s1/a/production", Status: "scheduled", NotBefore: at(30), CreatedAt: now}},
			want: map[string]outcome{},
		},
		{
			name: "queue is FIFO and a released lock admits the head",
			runs: []Run{
				{RunID: "r3", SiteID: "s1", LockKey: "s1/a/production", Status: "queued", QueuedAt: at(-1), Position: pos(2), CreatedAt: now},
				{RunID: "r2", SiteID: "s1", LockKey: "s1/a/production", Status: "queued", QueuedAt: at(-2), Position: pos(1), CreatedAt: now},
			},
			want: map[string]outcome{"r2": {"ready", 0, "run.ready"}, "r3": {"queued", 1, "run.queued"}},
		},
		{
			name: "a run blocked by its own lock does not hold back others",
			runs: []Run{
				{RunID: "r1", SiteID: "s1", LockKey: "s1/a/production", Status: "active", HoldsLock: true, CreatedAt: now},
				{RunID: "r2", SiteID: "s1", LockKey: "s1/a/production", Status: "queued", QueuedAt: at(-2), Position: pos(1), CreatedAt: now},
				{RunID: "r3", SiteID: "s1", LockKey: "s1/b/production", Status: "queued", QueuedAt: at(-1), Position: pos(2), CreatedAt: now},
			},
			want: map[string]outcome{"r3": {"ready", 0, "run.ready"}},
		},
		{
			name: "unchanged positions emit nothing",
			runs: []Run{
				{RunID: "r1", SiteID: "s1", LockKey: "s1/a/production", Status: "active", HoldsLock: true, CreatedAt: now},
				{RunID: "r2", SiteID: "s1", LockKey: "s1/a/production", Status: "queued", QueuedAt: at(-2), Position: pos(1), CreatedAt: now},
			},
			want: map[string]outcome{},
		},
		{
			name: "queued runs keep their place ahead of newly due ones",
			runs: []Run{
				{RunID: "r1", SiteID: "s1", LockKey: "s1/a/production", Status: "active", HoldsLock: true, CreatedAt: now},
				{RunID: "rNew", SiteID: "s1", LockKey: "s1/a/production", Status: "scheduled", NotBefore: at(-10), CreatedAt: at(-20).UTC()},
				{RunID: "rOld", SiteID: "s1", LockKey: "s1/a/production", Status: "queued", QueuedAt: at(-1), Position: pos(1), CreatedAt: now},
			},
			want: map[string]outcome{"rNew": {"queued", 2, "run.queued"}},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cp := caps
			if tc.caps != (Caps{}) {
				cp = tc.caps
			}
			got := summarize(Plan(tc.runs, cp, now))
			if !reflect.DeepEqual(got, tc.want) {
				t.Errorf("Plan = %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestPlanNewlyQueuedGetsQueuedAt(t *testing.T) {
	runs := []Run{
		{RunID: "r1", SiteID: "s1", LockKey: "k", Status: "active", HoldsLock: true, CreatedAt: now},
		{RunID: "r2", SiteID: "s1", LockKey: "k", Status: "scheduled", CreatedAt: now},
	}
	ch := Plan(runs, Caps{PerSite: 2, Fleet: 2}, now)
	if len(ch) != 1 || ch[0].QueuedAt == nil || !ch[0].QueuedAt.Equal(now) || ch[0].HoldsLock {
		t.Fatalf("changes %+v", ch)
	}
}
