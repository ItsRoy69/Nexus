package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/jackc/pgx/v5"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/clock"
	"nexus.local/fleet/internal/results"
)

func bytesReader(b []byte) io.Reader { return bytes.NewReader(b) }

type runRow struct {
	RunID         string
	SiteID        string
	TaskID        string
	IssueKey      *string
	PlanHash      string
	RequestSHA    string
	Environment   string
	LockKey       string
	Status        c.RunStatus
	HoldsLock     bool
	QueuedAt      *time.Time
	QueuePosition *int64
	NotBefore     *time.Time
	CallbackURL   string
	Steps         []c.Step
	Outcome       *string
	CloseReason   *string
	CancelReason  *string
	CPUMs         int64
	CreatedAt     time.Time
	UpdatedAt     time.Time
	ClosedAt      *time.Time
}

const runCols = `run_id, site_id, task_id, issue_key, plan_hash, request_sha256, environment, lock_key,
	status, holds_lock, queued_at, queue_position, not_before, callback_url, steps, outcome, close_reason,
	cancel_reason, cpu_ms, created_at, updated_at, closed_at`

var errNoRun = errors.New("run not found")

func getRun(ctx context.Context, q querier, runID string, forUpdate bool) (*runRow, error) {
	sql := `SELECT ` + runCols + ` FROM fleet.runs WHERE run_id = $1`
	if forUpdate {
		sql += ` FOR UPDATE`
	}
	var r runRow
	var status string
	var steps []byte
	err := q.QueryRow(ctx, sql, runID).Scan(&r.RunID, &r.SiteID, &r.TaskID, &r.IssueKey, &r.PlanHash,
		&r.RequestSHA, &r.Environment, &r.LockKey, &status, &r.HoldsLock, &r.QueuedAt, &r.QueuePosition,
		&r.NotBefore, &r.CallbackURL, &steps, &r.Outcome, &r.CloseReason, &r.CancelReason, &r.CPUMs,
		&r.CreatedAt, &r.UpdatedAt, &r.ClosedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errNoRun
	}
	if err != nil {
		return nil, fmt.Errorf("load run: %w", err)
	}
	r.Status = c.RunStatus(status)
	if err := json.Unmarshal(steps, &r.Steps); err != nil {
		return nil, fmt.Errorf("load run steps: %w", err)
	}
	return &r, nil
}

func loadStates(ctx context.Context, q querier, runID string) ([]c.RunStepState, map[string]c.RunStepState, error) {
	rows, err := q.Query(ctx, `SELECT step_id, status, attempts, last_execution_id, started_at, finished_at
		FROM fleet.step_states WHERE run_id = $1 ORDER BY position`, runID)
	if err != nil {
		return nil, nil, fmt.Errorf("load step states: %w", err)
	}
	defer rows.Close()
	var list []c.RunStepState
	byID := map[string]c.RunStepState{}
	for rows.Next() {
		var st c.RunStepState
		var status string
		var attempts int64
		var started, finished *time.Time
		if err := rows.Scan(&st.StepID, &status, &attempts, &st.LastExecutionID, &started, &finished); err != nil {
			return nil, nil, fmt.Errorf("load step states: %w", err)
		}
		st.Status = c.StepStatus(status)
		st.Attempts = attempts
		st.StartedAt = clock.FormatPtr(started)
		st.FinishedAt = clock.FormatPtr(finished)
		list = append(list, st)
		byID[st.StepID] = st
	}
	return list, byID, rows.Err()
}

func (r *runRow) contract(states []c.RunStepState) c.Run {
	var outcome *c.RunOutcome
	if r.Outcome != nil {
		o := c.RunOutcome(*r.Outcome)
		outcome = &o
	}
	if states == nil {
		states = []c.RunStepState{}
	}
	steps := r.Steps
	if steps == nil {
		steps = []c.Step{}
	}
	return c.Run{
		RunID: r.RunID, SiteID: r.SiteID, TaskID: r.TaskID, IssueKey: r.IssueKey, PlanHash: r.PlanHash,
		Status: r.Status, QueuePosition: r.QueuePosition, LockKey: r.LockKey,
		NotBefore: clock.FormatPtr(r.NotBefore), Steps: steps, StepStates: states, Outcome: outcome,
		CPUMs: r.CPUMs, CreatedAt: clock.Format(r.CreatedAt), UpdatedAt: clock.Format(r.UpdatedAt),
		ClosedAt: clock.FormatPtr(r.ClosedAt),
	}
}

func (s *Service) loadRunContract(ctx context.Context, q querier, runID string) (c.Run, error) {
	r, err := getRun(ctx, q, runID, false)
	if err != nil {
		return c.Run{}, err
	}
	states, _, err := loadStates(ctx, q, runID)
	if err != nil {
		return c.Run{}, err
	}
	return r.contract(states), nil
}

func (r *runRow) step(id string) (c.Step, bool) {
	for _, st := range r.Steps {
		if st.StepID == id {
			return st, true
		}
	}
	return c.Step{}, false
}

type jobRow struct {
	JobID             string
	ExecutionID       string
	RunID             string
	SiteID            string
	StepID            string
	NodeID            string
	Attempt           int64
	DispatchID        string
	Kind              c.StepKind
	Idempotent        bool
	State             string
	NotBefore         time.Time
	NotAfter          time.Time
	DeliveredAt       *time.Time
	StartedAt         *time.Time
	FinishedAt        *time.Time
	NodeFinalAt       *time.Time
	CancelRequestedAt *time.Time
}

const jobCols = `job_id, execution_id, run_id, site_id, step_id, node_id, attempt, dispatch_id, kind,
	idempotent, state, not_before, not_after, delivered_at, started_at, finished_at, node_final_at,
	cancel_requested_at`

var errNoJob = errors.New("job not found")

func getJob(ctx context.Context, q querier, jobID string, forUpdate bool) (*jobRow, error) {
	sql := `SELECT ` + jobCols + ` FROM fleet.jobs WHERE job_id = $1`
	if forUpdate {
		sql += ` FOR UPDATE`
	}
	var j jobRow
	var kind string
	err := q.QueryRow(ctx, sql, jobID).Scan(&j.JobID, &j.ExecutionID, &j.RunID, &j.SiteID, &j.StepID,
		&j.NodeID, &j.Attempt, &j.DispatchID, &kind, &j.Idempotent, &j.State, &j.NotBefore, &j.NotAfter,
		&j.DeliveredAt, &j.StartedAt, &j.FinishedAt, &j.NodeFinalAt, &j.CancelRequestedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errNoJob
	}
	if err != nil {
		return nil, fmt.Errorf("load job: %w", err)
	}
	j.Kind = c.StepKind(kind)
	return &j, nil
}

func (j *jobRow) outstanding() bool {
	return j.State == "queued" || j.State == "delivered" || j.State == "started"
}

func (j *jobRow) facts(r *runRow) results.Job {
	return results.Job{
		ExecutionID: j.ExecutionID, JobID: j.JobID, RunID: j.RunID, SiteID: j.SiteID, TaskID: r.TaskID,
		StepID: j.StepID, DispatchID: j.DispatchID, NodeID: j.NodeID, Attempt: j.Attempt, Kind: j.Kind,
		Idempotent: j.Idempotent, StartedAt: j.StartedAt, DeliveredAt: j.DeliveredAt,
	}
}

// finishJob records a job's final result, updates its step when this job is the step's latest
// attempt, adds its CPU time to the run and emits step.result, all in the caller's transaction.
func (s *Service) finishJob(ctx context.Context, tx pgx.Tx, r *runRow, j *jobRow, res c.ToolResult, state string, nodeFinal bool, cancelNode bool) error {
	now := s.clock.Now()
	body, err := json.Marshal(res)
	if err != nil {
		return fmt.Errorf("marshal result: %w", err)
	}
	var nodeFinalAt, cancelAt *time.Time
	if nodeFinal {
		nodeFinalAt = &now
	}
	if cancelNode && j.DeliveredAt != nil {
		cancelAt = &now
	}
	if _, err := tx.Exec(ctx, `UPDATE fleet.jobs SET state = $2, finished_at = $3, result = $4,
		node_final_at = COALESCE(node_final_at, $5), cancel_requested_at = COALESCE(cancel_requested_at, $6)
		WHERE job_id = $1`, j.JobID, state, now, json.RawMessage(body), nodeFinalAt, cancelAt); err != nil {
		return fmt.Errorf("finish job: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE fleet.step_states SET status = $4, finished_at = $5,
		started_at = COALESCE(started_at, $6)
		WHERE run_id = $1 AND step_id = $2 AND attempts = $3`,
		j.RunID, j.StepID, j.Attempt, string(results.StepStatus(res.Status)), now, j.StartedAt); err != nil {
		return fmt.Errorf("update step state: %w", err)
	}
	if res.Metrics.CPUMs > 0 {
		if _, err := tx.Exec(ctx, `UPDATE fleet.runs SET cpu_ms = cpu_ms + $2, updated_at = $3 WHERE run_id = $1`,
			r.RunID, res.Metrics.CPUMs, now); err != nil {
			return fmt.Errorf("add cpu time: %w", err)
		}
	} else if _, err := tx.Exec(ctx, `UPDATE fleet.runs SET updated_at = $2 WHERE run_id = $1`, r.RunID, now); err != nil {
		return fmt.Errorf("touch run: %w", err)
	}
	return s.emit(ctx, tx, r, c.RunEvent{Type: c.RunEventTypeStepResult, StepID: j.StepID, NodeID: j.NodeID, Result: &res})
}
