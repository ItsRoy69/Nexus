package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/admission"
	"nexus.local/fleet/internal/apierr"
	"nexus.local/fleet/internal/clock"
	"nexus.local/fleet/internal/expand"
	"nexus.local/fleet/internal/results"
	"nexus.local/fleet/internal/webhook"
)

var (
	idRe       = regexp.MustCompile(`^[A-Za-z0-9_-]{1,100}$`)
	siteIDRe   = regexp.MustCompile(`^[A-Za-z0-9:/._-]{1,200}$`)
	issueKeyRe = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,9}-[0-9]{1,9}$`)
	sha256Re   = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

// ValidSiteID reports whether a site ID is well formed.
func ValidSiteID(s string) bool { return siteIDRe.MatchString(s) }

// ValidRunID reports whether a run ID is well formed.
func ValidRunID(s string) bool { return idRe.MatchString(s) }

func actionTarget(a c.Action) string {
	if a.Type == "run_suite" {
		return a.Suite
	}
	return a.Service
}

// LockKey is the E7.2 lock: one admitted run per site, service and environment.
func LockKey(siteID string, a c.Action) string {
	return siteID + "/" + actionTarget(a) + "/" + a.Environment
}

func validateCreate(req c.CreateRunRequest) error {
	switch {
	case !idRe.MatchString(req.RunID):
		return apierr.Invalid("runId is missing or malformed", nil)
	case !siteIDRe.MatchString(req.SiteID):
		return apierr.Invalid("siteId is missing or malformed", nil)
	case !idRe.MatchString(req.TaskID):
		return apierr.Invalid("taskId is missing or malformed", nil)
	case !sha256Re.MatchString(req.PlanHash):
		return apierr.Invalid("planHash must be 64 lowercase hex characters", nil)
	case len(req.Actions) == 0:
		return apierr.Invalid("at least one action is required", nil)
	case !envNameRe.MatchString(req.Environment):
		return apierr.Invalid("environment is missing or malformed", nil)
	case !webhook.ValidCallbackURL(req.CallbackURL):
		return apierr.Invalid("callbackUrl must be an absolute http or https URL without credentials", nil)
	case req.IssueKey != nil && !issueKeyRe.MatchString(*req.IssueKey):
		return apierr.Invalid("issueKey is malformed", nil)
	}
	for i, a := range req.Actions {
		if a.Environment != req.Environment {
			return apierr.Invalid(fmt.Sprintf("action %d targets %q but the run is for %q", i, a.Environment, req.Environment), nil)
		}
	}
	if req.NotBefore != nil {
		if _, err := clock.Parse(*req.NotBefore); err != nil {
			return apierr.Invalid("notBefore must be an ISO 8601 UTC timestamp", nil)
		}
	}
	return nil
}

// nodeForPlacement is what expansion and admission need to know about a chosen node.
type nodeForPlacement struct {
	NodeID       string
	Name         string
	Kind         string
	SiteID       *string
	Environments []string
	Revoked      bool
}

func loadPlacementNodes(ctx context.Context, q querier, ids []string) (map[string]nodeForPlacement, error) {
	rows, err := q.Query(ctx, `SELECT node_id, name, kind, site_id, environments, revoked_at IS NOT NULL
		FROM fleet.nodes WHERE node_id = ANY($1)`, ids)
	if err != nil {
		return nil, fmt.Errorf("load nodes: %w", err)
	}
	defer rows.Close()
	out := map[string]nodeForPlacement{}
	for rows.Next() {
		var n nodeForPlacement
		if err := rows.Scan(&n.NodeID, &n.Name, &n.Kind, &n.SiteID, &n.Environments, &n.Revoked); err != nil {
			return nil, fmt.Errorf("load nodes: %w", err)
		}
		out[n.NodeID] = n
	}
	return out, rows.Err()
}

// usable reports whether a site may place work on a node.
func (n nodeForPlacement) usable(siteID string) bool {
	if n.Revoked {
		return false
	}
	return n.Kind == "sandbox" || (n.SiteID != nil && *n.SiteID == siteID)
}

// Expand is C8 POST /expand: pure and deterministic for the same input and node names.
func (s *Service) Expand(ctx context.Context, raw []byte) (c.ExpandResponse, error) {
	var req c.ExpandRequest
	if err := decodeStrict(raw, &req); err != nil {
		return c.ExpandResponse{}, invalidJSON(err)
	}
	if !siteIDRe.MatchString(req.SiteID) {
		return c.ExpandResponse{}, apierr.Invalid("siteId is missing or malformed", nil)
	}
	nodes, err := loadPlacementNodes(ctx, s.pool, req.Placement.NodeIDs)
	if err != nil {
		return c.ExpandResponse{}, err
	}
	names := map[string]string{}
	for id, n := range nodes {
		if n.usable(req.SiteID) {
			names[id] = n.Name
		}
	}
	steps, err := expand.Expand(expand.Input{
		Actions: req.Actions, Placement: req.Placement, Services: req.Services,
		HealthChecks: req.HealthChecks, NodeNames: names,
	})
	if err != nil {
		return c.ExpandResponse{}, expandError(err)
	}
	return c.ExpandResponse{Steps: steps}, nil
}

func expandError(err error) error {
	var ie *expand.InvalidError
	if errors.As(err, &ie) {
		return apierr.Invalid(ie.Msg, ie.Details)
	}
	return err
}

// CreateResult is a run and whether this call created it.
type CreateResult struct {
	Run     c.Run
	Created bool
}

// CreateRun is C8 POST /runs. It re-expands the plan, recomputes the plan hash and refuses a
// mismatch, then admits the run, schedules it or queues it. A repeat with the same body returns
// the run; the same runId with a different body is a conflict.
func (s *Service) CreateRun(ctx context.Context, raw []byte) (CreateResult, error) {
	var req c.CreateRunRequest
	if err := decodeStrict(raw, &req); err != nil {
		return CreateResult{}, invalidJSON(err)
	}
	var parts struct {
		Actions   json.RawMessage `json:"actions"`
		Placement json.RawMessage `json:"placement"`
	}
	if err := json.Unmarshal(raw, &parts); err != nil {
		return CreateResult{}, invalidJSON(err)
	}
	if err := validateCreate(req); err != nil {
		return CreateResult{}, err
	}
	sum, err := canonicalSHA256(raw)
	if err != nil {
		return CreateResult{}, err
	}
	var out CreateResult
	err = s.tx(ctx, func(tx pgx.Tx) error {
		if err := lockAdmission(ctx, tx); err != nil {
			return err
		}
		existing, err := getRun(ctx, tx, req.RunID, true)
		switch {
		case err == nil:
			if existing.RequestSHA != sum {
				return apierr.Conflict("run_id_reused", "a different run already uses this runId", nil)
			}
			out.Run, err = s.loadRunContract(ctx, tx, req.RunID)
			return err
		case !errors.Is(err, errNoRun):
			return err
		}
		var deleting *time.Time
		if err := tx.QueryRow(ctx, `SELECT deleting_since FROM fleet.sites WHERE site_id = $1`, req.SiteID).Scan(&deleting); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("load site: %w", err)
		}
		if deleting != nil {
			return apierr.RetryableConflict("site_deleting", "the site is being deleted; try again shortly")
		}
		nodes, err := loadPlacementNodes(ctx, tx, req.Placement.NodeIDs)
		if err != nil {
			return err
		}
		names := map[string]string{}
		for _, id := range req.Placement.NodeIDs {
			n, ok := nodes[id]
			if !ok || !n.usable(req.SiteID) || !contains(n.Environments, req.Environment) {
				return apierr.Conflict("node_not_available", "node "+id+" can't run this site's "+req.Environment+" work", map[string]any{"nodeId": id})
			}
			names[id] = n.Name
		}
		steps, err := expand.Expand(expand.Input{
			Actions: req.Actions, Placement: req.Placement, Services: req.Services,
			HealthChecks: req.HealthChecks, NodeNames: names,
		})
		if err != nil {
			return expandError(err)
		}
		hash, err := c.PlanHash(parts.Actions, steps, parts.Placement)
		if err != nil {
			return apierr.Invalid("the plan can't be hashed: "+err.Error(), nil)
		}
		if hash != req.PlanHash {
			return apierr.Conflict("plan_hash_mismatch", "the plan hash does not match the fleet's own expansion of this plan", map[string]any{"fleetPlanHash": hash})
		}
		now := s.clock.Now()
		var notBefore *time.Time
		if req.NotBefore != nil {
			t, _ := clock.Parse(*req.NotBefore)
			t = t.Truncate(time.Millisecond)
			notBefore = &t
		}
		stepsJSON, err := json.Marshal(steps)
		if err != nil {
			return fmt.Errorf("marshal steps: %w", err)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO fleet.runs (run_id, site_id, task_id, issue_key, plan_hash,
			request_sha256, environment, lock_key, status, not_before, callback_url, steps, created_at, updated_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'scheduled', $9, $10, $11, $12, $12)`,
			req.RunID, req.SiteID, req.TaskID, req.IssueKey, req.PlanHash, sum, req.Environment,
			LockKey(req.SiteID, req.Actions[0]), notBefore, req.CallbackURL, json.RawMessage(stepsJSON), now); err != nil {
			return fmt.Errorf("insert run: %w", err)
		}
		for i, st := range steps {
			if _, err := tx.Exec(ctx, `INSERT INTO fleet.step_states (run_id, step_id, position, status) VALUES ($1, $2, $3, 'pending')`,
				req.RunID, st.StepID, i); err != nil {
				return fmt.Errorf("insert step state: %w", err)
			}
		}
		if err := s.admit(ctx, tx); err != nil {
			return err
		}
		r, err := getRun(ctx, tx, req.RunID, true)
		if err != nil {
			return err
		}
		if r.Status == c.RunStatusScheduled {
			msg := "Scheduled for " + clock.Format(*r.NotBefore)
			if err := s.emit(ctx, tx, r, c.RunEvent{Type: c.RunEventTypeRunScheduled, Message: msg}); err != nil {
				return err
			}
		}
		out.Created = true
		out.Run, err = s.loadRunContract(ctx, tx, req.RunID)
		return err
	})
	if err != nil {
		return CreateResult{}, err
	}
	return out, nil
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// admit applies the admission plan to every open run, emitting run.ready and run.queued.
// The caller holds the admission lock.
func (s *Service) admit(ctx context.Context, tx pgx.Tx) error {
	rows, err := tx.Query(ctx, `SELECT run_id, site_id, lock_key, status, holds_lock, not_before, queued_at,
		created_at, queue_position FROM fleet.runs WHERE status IN ('queued', 'scheduled', 'ready', 'active', 'canceling')`)
	if err != nil {
		return fmt.Errorf("load open runs: %w", err)
	}
	var open []admission.Run
	for rows.Next() {
		var a admission.Run
		if err := rows.Scan(&a.RunID, &a.SiteID, &a.LockKey, &a.Status, &a.HoldsLock, &a.NotBefore, &a.QueuedAt,
			&a.CreatedAt, &a.Position); err != nil {
			rows.Close()
			return fmt.Errorf("load open runs: %w", err)
		}
		open = append(open, a)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return fmt.Errorf("load open runs: %w", err)
	}
	now := s.clock.Now()
	for _, ch := range admission.Plan(open, s.caps, now) {
		if _, err := tx.Exec(ctx, `UPDATE fleet.runs SET status = $2, holds_lock = $3, queued_at = $4,
			queue_position = $5, updated_at = $6 WHERE run_id = $1`,
			ch.RunID, ch.Status, ch.HoldsLock, ch.QueuedAt, ch.Position, now); err != nil {
			return fmt.Errorf("admit run: %w", err)
		}
		r, err := getRun(ctx, tx, ch.RunID, false)
		if err != nil {
			return err
		}
		ev := c.RunEvent{Type: c.RunEventType(ch.Event)}
		if ch.Event == string(c.RunEventTypeRunQueued) {
			ahead := *ch.Position - 1
			ev.Position = ch.Position
			ev.Message = fmt.Sprintf("Queued, %d ahead", ahead)
		}
		if err := s.emit(ctx, tx, r, ev); err != nil {
			return err
		}
	}
	return nil
}

// GetRun is C8 GET /runs/{runId}.
func (s *Service) GetRun(ctx context.Context, runID string) (c.Run, error) {
	run, err := s.loadRunContract(ctx, s.pool, runID)
	if errors.Is(err, errNoRun) {
		return c.Run{}, apierr.NotFound("no such run")
	}
	return run, err
}

// StartNow is C8 POST /runs/{runId}/start-now: a scheduled run's notBefore becomes now.
func (s *Service) StartNow(ctx context.Context, runID string) (c.Run, error) {
	var out c.Run
	err := s.tx(ctx, func(tx pgx.Tx) error {
		if err := lockAdmission(ctx, tx); err != nil {
			return err
		}
		r, err := getRun(ctx, tx, runID, true)
		if errors.Is(err, errNoRun) {
			return apierr.NotFound("no such run")
		}
		if err != nil {
			return err
		}
		if r.Status != c.RunStatusScheduled {
			return apierr.Conflict("not_scheduled", "only a scheduled run can start now; this one is "+string(r.Status), nil)
		}
		now := s.clock.Now()
		if _, err := tx.Exec(ctx, `UPDATE fleet.runs SET not_before = $2, updated_at = $2 WHERE run_id = $1`, runID, now); err != nil {
			return fmt.Errorf("start now: %w", err)
		}
		if err := s.admit(ctx, tx); err != nil {
			return err
		}
		out, err = s.loadRunContract(ctx, tx, runID)
		return err
	})
	return out, err
}

// cleanReason is the orchestrator's reason as it appears in run events: redacted, one line,
// at most redact.MaxLineRunes.
func (s *Service) cleanReason(raw, def string) string {
	r := strings.TrimSpace(s.redactor.Line(raw))
	if r == "" {
		return def
	}
	return r
}

// CancelRun is C8 POST /runs/{runId}/cancel. The run becomes canceling: no new forward
// dispatches, jobs nobody picked up are withdrawn (and reported canceled), and nodes are told
// to stop in-flight jobs on their next heartbeat. The orchestrator compensates and closes.
func (s *Service) CancelRun(ctx context.Context, runID string, raw []byte) (c.Run, error) {
	var req c.CancelRunRequest
	if err := decodeStrict(raw, &req); err != nil {
		return c.Run{}, invalidJSON(err)
	}
	reason := s.cleanReason(req.Reason, "Canceled")
	var out c.Run
	err := s.tx(ctx, func(tx pgx.Tx) error {
		if err := lockAdmission(ctx, tx); err != nil {
			return err
		}
		r, err := getRun(ctx, tx, runID, true)
		if errors.Is(err, errNoRun) {
			return apierr.NotFound("no such run")
		}
		if err != nil {
			return err
		}
		switch r.Status {
		case c.RunStatusClosed:
			return apierr.Conflict("run_closed", "the run already finished", nil)
		case c.RunStatusCanceling:
			out, err = s.loadRunContract(ctx, tx, runID)
			return err
		}
		now := s.clock.Now()
		if _, err := tx.Exec(ctx, `UPDATE fleet.runs SET status = 'canceling', cancel_reason = $2, queued_at = NULL,
			queue_position = NULL, updated_at = $3 WHERE run_id = $1`, runID, reason, now); err != nil {
			return fmt.Errorf("cancel run: %w", err)
		}
		r.Status = c.RunStatusCanceling
		if err := s.emit(ctx, tx, r, c.RunEvent{Type: c.RunEventTypeRunCanceling, Message: reason}); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT job_id FROM fleet.jobs WHERE run_id = $1 AND state IN ('queued', 'delivered', 'started') ORDER BY job_id`, runID)
		if err != nil {
			return fmt.Errorf("load jobs: %w", err)
		}
		var ids []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return fmt.Errorf("load jobs: %w", err)
			}
			ids = append(ids, id)
		}
		rows.Close()
		for _, id := range ids {
			j, err := getJob(ctx, tx, id, true)
			if err != nil {
				return err
			}
			if j.State == "queued" {
				if err := s.finishJob(ctx, tx, r, j, results.Withdrawn(j.facts(r), now), "withdrawn", false, false); err != nil {
					return err
				}
				continue
			}
			if _, err := tx.Exec(ctx, `UPDATE fleet.jobs SET cancel_requested_at = COALESCE(cancel_requested_at, $2) WHERE job_id = $1`, id, now); err != nil {
				return fmt.Errorf("request job cancel: %w", err)
			}
		}
		if err := s.admit(ctx, tx); err != nil {
			return err
		}
		out, err = s.loadRunContract(ctx, tx, runID)
		return err
	})
	return out, err
}

// CloseRun is C8 POST /runs/{runId}/close: the orchestrator's decided outcome. It releases the
// lock and the caps. Closing twice with the same outcome is a no-op; nothing may be in flight.
func (s *Service) CloseRun(ctx context.Context, runID string, raw []byte) (c.Run, error) {
	var req c.CloseRunRequest
	if err := decodeStrict(raw, &req); err != nil {
		return c.Run{}, invalidJSON(err)
	}
	switch req.Outcome {
	case c.RunOutcomeSucceeded, c.RunOutcomeFailed, c.RunOutcomeRolledBack, c.RunOutcomeCanceled:
	default:
		return c.Run{}, apierr.Invalid("outcome must be succeeded, failed, rolled_back or canceled", nil)
	}
	reason := s.cleanReason(req.Reason, "Closed")
	var out c.Run
	err := s.tx(ctx, func(tx pgx.Tx) error {
		if err := lockAdmission(ctx, tx); err != nil {
			return err
		}
		r, err := getRun(ctx, tx, runID, true)
		if errors.Is(err, errNoRun) {
			return apierr.NotFound("no such run")
		}
		if err != nil {
			return err
		}
		if r.Status == c.RunStatusClosed {
			if r.Outcome != nil && *r.Outcome == string(req.Outcome) {
				out, err = s.loadRunContract(ctx, tx, runID)
				return err
			}
			return apierr.Conflict("already_closed", "the run is already closed with a different outcome", nil)
		}
		rows, err := tx.Query(ctx, `SELECT DISTINCT step_id FROM fleet.jobs WHERE run_id = $1 AND state IN ('queued', 'delivered', 'started') ORDER BY step_id`, runID)
		if err != nil {
			return fmt.Errorf("load in-flight steps: %w", err)
		}
		var inFlight []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return fmt.Errorf("load in-flight steps: %w", err)
			}
			inFlight = append(inFlight, id)
		}
		rows.Close()
		if len(inFlight) > 0 {
			return apierr.Conflict("steps_in_flight", "steps are still running; cancel the run and wait for their results", map[string]any{"stepIds": inFlight})
		}
		now := s.clock.Now()
		if _, err := tx.Exec(ctx, `UPDATE fleet.runs SET status = 'closed', outcome = $2, close_reason = $3, closed_at = $4,
			holds_lock = false, queued_at = NULL, queue_position = NULL, updated_at = $4 WHERE run_id = $1`,
			runID, string(req.Outcome), reason, now); err != nil {
			return fmt.Errorf("close run: %w", err)
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet.step_states SET status = 'skipped' WHERE run_id = $1 AND status = 'pending'`, runID); err != nil {
			return fmt.Errorf("skip pending steps: %w", err)
		}
		r.Status = c.RunStatusClosed
		if err := s.emit(ctx, tx, r, c.RunEvent{Type: c.RunEventTypeRunClosed, Message: reason}); err != nil {
			return err
		}
		if err := s.admit(ctx, tx); err != nil {
			return err
		}
		out, err = s.loadRunContract(ctx, tx, runID)
		return err
	})
	return out, err
}
