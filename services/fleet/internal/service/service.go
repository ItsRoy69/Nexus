// Package service is the fleet: runs and their lifecycle, signed dispatch, node jobs and
// events, offline and timeout detection, enrolment, and the run-event outbox. Postgres is the
// source of truth; every state change and the run events describing it commit together, and
// events are delivered only after the commit (persist before emit). The fleet reports facts;
// the orchestrator decides outcomes (D16).
package service

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"regexp"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/admission"
	"nexus.local/fleet/internal/apierr"
	"nexus.local/fleet/internal/clock"
	"nexus.local/fleet/internal/pki"
	"nexus.local/fleet/internal/redact"
	"nexus.local/fleet/internal/webhook"
)

// Timing rules from packages/contracts/README.md.
const (
	OfflineAfter     = 30 * time.Second // no heartbeat for this long: offline
	TimeoutGrace     = 30 * time.Second // no final event by notAfter + this: timed_out
	PickupWindow     = 60 * time.Second // a job's notAfter = issuedAt + this + timeoutSec
	MaxWait          = 25 * time.Second // long-poll limit for GET /jobs/next
	MaxLogLines      = 50               // lines per step.log event
	cancelHintWindow = time.Hour        // how long a node keeps being told to stop a job
)

// SandboxNode describes one shared development node (deploy/fleet/sandbox.json).
type SandboxNode struct {
	Name         string      `json:"name"`
	Region       string      `json:"region"`
	GridZone     string      `json:"gridZone"`
	Environments []string    `json:"environments"`
	Power        c.NodePower `json:"power"`
	CostPerHour  c.Money     `json:"costPerHour"`
}

// NodeDefaults are the power and cost figures for enrolled nodes until an admin sets them.
type NodeDefaults struct {
	Power       c.NodePower
	CostPerHour c.Money
}

// Options are the service's dependencies.
type Options struct {
	Pool           *pgxpool.Pool
	Clock          clock.Clock
	Logger         *slog.Logger
	SigningKey     ed25519.PrivateKey
	KeyID          string
	CA             *pki.CA
	Caps           admission.Caps
	NodeAPIURL     string
	BootstrapToken string // development only; empty disables bootstrap enrolment
	Sandbox        []SandboxNode
	Sender         *webhook.Sender
	NodeDefaults   NodeDefaults
	GiveUpAfter    time.Duration // webhook retry limit; default webhook.GiveUpAfter
}

// Service is the fleet.
type Service struct {
	pool        *pgxpool.Pool
	clock       clock.Clock
	log         *slog.Logger
	key         ed25519.PrivateKey
	keyID       string
	ca          *pki.CA
	caps        admission.Caps
	nodeAPIURL  string
	bootstrap   string
	sandbox     map[string]SandboxNode
	sender      *webhook.Sender
	defaults    NodeDefaults
	giveUpAfter time.Duration
	redactor    *redact.Redactor
	waiters     *waiters
	kick        chan struct{}
}

// New builds the service.
func New(o Options) *Service {
	sb := make(map[string]SandboxNode, len(o.Sandbox))
	for _, n := range o.Sandbox {
		sb[n.Name] = n
	}
	if o.Clock == nil {
		o.Clock = clock.Real{}
	}
	if o.Logger == nil {
		o.Logger = slog.New(slog.NewTextHandler(os.Stderr, nil))
	}
	if o.GiveUpAfter == 0 {
		o.GiveUpAfter = webhook.GiveUpAfter
	}
	return &Service{
		pool: o.Pool, clock: o.Clock, log: o.Logger, key: o.SigningKey, keyID: o.KeyID, ca: o.CA,
		caps: o.Caps, nodeAPIURL: o.NodeAPIURL, bootstrap: o.BootstrapToken, sandbox: sb,
		sender: o.Sender, defaults: o.NodeDefaults, giveUpAfter: o.GiveUpAfter,
		redactor: redact.New(), waiters: &waiters{chans: map[string]chan struct{}{}},
		kick: make(chan struct{}, 1),
	}
}

// SigningKeys are the public keys nodes pin to verify jobs.
func (s *Service) SigningKeys() []c.SigningKey {
	pub := s.key.Public().(ed25519.PublicKey)
	return []c.SigningKey{{KeyID: s.keyID, PublicKey: c.B64URL.EncodeToString(pub)}}
}

// Ping checks the database.
func (s *Service) Ping(ctx context.Context) error { return s.pool.Ping(ctx) }

var (
	nodeNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	envNameRe  = regexp.MustCompile(`^[a-z][a-z0-9-]{1,31}$`)
	labelRe    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$`)
)

// LoadSandbox reads and checks deploy/fleet/sandbox.json.
func LoadSandbox(path string) ([]SandboxNode, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read sandbox file: %w", err)
	}
	var doc struct {
		Nodes []SandboxNode `json:"nodes"`
	}
	if err := decodeStrict(raw, &doc); err != nil {
		return nil, fmt.Errorf("sandbox file: %w", err)
	}
	seen := map[string]bool{}
	for _, n := range doc.Nodes {
		switch {
		case !nodeNameRe.MatchString(n.Name):
			return nil, fmt.Errorf("sandbox file: bad node name %q", n.Name)
		case seen[n.Name]:
			return nil, fmt.Errorf("sandbox file: node %q listed twice", n.Name)
		case !labelRe.MatchString(n.Region) || !labelRe.MatchString(n.GridZone):
			return nil, fmt.Errorf("sandbox file: node %q needs a region and a grid zone", n.Name)
		case len(n.Environments) == 0:
			return nil, fmt.Errorf("sandbox file: node %q needs environments", n.Name)
		case n.CostPerHour.Currency != "USD" || n.Power.MaxW < n.Power.IdleW || n.Power.IdleW < 0:
			return nil, fmt.Errorf("sandbox file: node %q has bad power or cost figures", n.Name)
		}
		for _, e := range n.Environments {
			if !envNameRe.MatchString(e) {
				return nil, fmt.Errorf("sandbox file: node %q has a bad environment %q", n.Name, e)
			}
		}
		seen[n.Name] = true
	}
	return doc.Nodes, nil
}

// decodeStrict decodes exactly one JSON document, refusing unknown fields.
func decodeStrict(raw []byte, v any) error {
	dec := json.NewDecoder(bytesReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if dec.More() {
		return errors.New("trailing data after the JSON document")
	}
	return nil
}

// invalidJSON wraps a decode error as a 400 without echoing the body.
func invalidJSON(err error) error {
	return apierr.Invalid("the request body does not match the contract: "+err.Error(), nil)
}

// canonicalSHA256 is the hash used to recognise a repeated request.
func canonicalSHA256(raw []byte) (string, error) {
	canon, err := c.Canonicalize(raw)
	if err != nil {
		return "", apierr.Invalid("the request body must be integer-only JSON (D27)", nil)
	}
	return c.SHA256Hex(canon), nil
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

type querier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// tx runs fn in a transaction and wakes the event deliverer after a successful commit.
func (s *Service) tx(ctx context.Context, fn func(pgx.Tx) error) error {
	if err := pgx.BeginFunc(ctx, s.pool, fn); err != nil {
		return err
	}
	select {
	case s.kick <- struct{}{}:
	default:
	}
	return nil
}

// lockAdmission serialises every transaction that changes which runs hold locks or slots.
func lockAdmission(ctx context.Context, tx pgx.Tx) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext('nexus.fleet.admission'))`); err != nil {
		return fmt.Errorf("admission lock: %w", err)
	}
	return nil
}

// emit appends one run event to the outbox inside the caller's transaction.
func (s *Service) emit(ctx context.Context, tx pgx.Tx, r *runRow, ev c.RunEvent) error {
	now := s.clock.Now()
	var seq int64
	if err := tx.QueryRow(ctx, `UPDATE fleet.runs SET last_seq = last_seq + 1 WHERE run_id = $1 RETURNING last_seq`, r.RunID).Scan(&seq); err != nil {
		return fmt.Errorf("allocate event seq: %w", err)
	}
	ev.RunID, ev.SiteID, ev.TaskID, ev.Seq, ev.At = r.RunID, r.SiteID, r.TaskID, seq, clock.Format(now)
	body, err := json.Marshal(ev)
	if err != nil {
		return fmt.Errorf("marshal run event: %w", err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO fleet.run_events (run_id, seq, body, callback_url, created_at, next_attempt_at)
		VALUES ($1, $2, $3, $4, $5, $5)`, r.RunID, seq, string(body), r.CallbackURL, now); err != nil {
		return fmt.Errorf("store run event: %w", err)
	}
	return nil
}

// waiters wakes long-polling nodes when a job is queued for them.
type waiters struct {
	mu    sync.Mutex
	chans map[string]chan struct{}
}

func (w *waiters) channel(node string) <-chan struct{} {
	w.mu.Lock()
	defer w.mu.Unlock()
	ch := w.chans[node]
	if ch == nil {
		ch = make(chan struct{})
		w.chans[node] = ch
	}
	return ch
}

func (w *waiters) wake(node string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if ch := w.chans[node]; ch != nil {
		close(ch)
		delete(w.chans, node)
	}
}
