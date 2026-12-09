package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/apierr"
	"nexus.local/fleet/internal/clock"
	"nexus.local/fleet/internal/dispatch"
)

// Dispatch is C8 POST /runs/{runId}/dispatch (D16): one Ed25519-signed job per step, queued for
// its node. Idempotent by dispatchId; all steps or none.
func (s *Service) Dispatch(ctx context.Context, runID string, raw []byte) (c.DispatchResponse, error) {
	var req c.DispatchRequest
	if err := decodeStrict(raw, &req); err != nil {
		return c.DispatchResponse{}, invalidJSON(err)
	}
	if !dispatch.ValidID(req.DispatchID) {
		return c.DispatchResponse{}, apierr.Invalid("dispatchId is missing or malformed", nil)
	}
	if len(req.StepIDs) == 0 || len(req.StepIDs) > 20 {
		return c.DispatchResponse{}, apierr.Invalid("stepIds must list 1 to 20 steps", nil)
	}
	sum, err := canonicalSHA256(raw)
	if err != nil {
		return c.DispatchResponse{}, err
	}
	var out c.DispatchResponse
	var nodes []string
	err = s.tx(ctx, func(tx pgx.Tx) error {
		var priorRun, priorSum string
		var priorResp []byte
		err := tx.QueryRow(ctx, `SELECT run_id, request_sha256, response FROM fleet.dispatches WHERE dispatch_id = $1`,
			req.DispatchID).Scan(&priorRun, &priorSum, &priorResp)
		switch {
		case err == nil:
			if priorRun != runID || priorSum != sum {
				return apierr.Conflict("dispatch_id_reused", "this dispatchId was used for a different request", nil)
			}
			return json.Unmarshal(priorResp, &out)
		case !errors.Is(err, pgx.ErrNoRows):
			return fmt.Errorf("load dispatch: %w", err)
		}
		r, err := getRun(ctx, tx, runID, true)
		if errors.Is(err, errNoRun) {
			return apierr.NotFound("no such run")
		}
		if err != nil {
			return err
		}
		_, states, err := loadStates(ctx, tx, runID)
		if err != nil {
			return err
		}
		if p := dispatch.Check(r.Status, r.Steps, states, req); p != nil {
			return apierr.Conflict(p.Reason, p.Message, map[string]any{"stepId": p.StepID})
		}
		// Never sign a job for a node that is gone or revoked (fail closed).
		var stepNodes []string
		for _, id := range req.StepIDs {
			st, _ := r.step(id)
			stepNodes = append(stepNodes, st.NodeID)
		}
		known, err := loadPlacementNodes(ctx, tx, stepNodes)
		if err != nil {
			return err
		}
		for _, id := range req.StepIDs {
			st, _ := r.step(id)
			if n, ok := known[st.NodeID]; !ok || !n.usable(r.SiteID) {
				return apierr.Conflict("node_not_available", "node "+st.NodeID+" is no longer enrolled for this site",
					map[string]any{"stepId": id, "nodeId": st.NodeID})
			}
		}
		now := s.clock.Now()
		out = c.DispatchResponse{DispatchID: req.DispatchID, Dispatches: make([]c.Dispatched, 0, len(req.StepIDs))}
		for _, id := range req.StepIDs {
			st, _ := r.step(id)
			job := c.Job{
				JobID: c.NewID("job", now), ExecutionID: c.NewID("exe", now), RunID: r.RunID, SiteID: r.SiteID,
				NodeID: st.NodeID, StepID: st.StepID, Attempt: req.Attempt, Kind: st.Kind, Service: st.Service,
				Version: st.Version, Params: st.Params, PlanHash: r.PlanHash, IssuedAt: clock.Format(now),
				NotBefore: clock.Format(now), NotAfter: clock.Format(now.Add(PickupWindow + time.Duration(st.TimeoutSec)*time.Second)),
				TimeoutSec: st.TimeoutSec, KeyID: s.keyID,
			}
			signed, err := c.SignJob(job, s.key)
			if err != nil {
				return fmt.Errorf("sign job: %w", err)
			}
			signedJSON, err := json.Marshal(signed)
			if err != nil {
				return fmt.Errorf("marshal signed job: %w", err)
			}
			notAfter, _ := clock.Parse(job.NotAfter)
			if _, err := tx.Exec(ctx, `INSERT INTO fleet.jobs (job_id, execution_id, run_id, site_id, step_id, node_id,
				attempt, dispatch_id, kind, idempotent, signed_job, state, not_before, not_after, created_at)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'queued', $12, $13, $12)`,
				job.JobID, job.ExecutionID, r.RunID, r.SiteID, st.StepID, st.NodeID, req.Attempt, req.DispatchID,
				string(st.Kind), st.Idempotent, string(signedJSON), now, notAfter); err != nil {
				return fmt.Errorf("insert job: %w", err)
			}
			if _, err := tx.Exec(ctx, `UPDATE fleet.step_states SET status = 'dispatched', attempts = $3,
				last_execution_id = $4, started_at = NULL, finished_at = NULL WHERE run_id = $1 AND step_id = $2`,
				r.RunID, st.StepID, req.Attempt, job.ExecutionID); err != nil {
				return fmt.Errorf("update step state: %w", err)
			}
			if err := s.emit(ctx, tx, r, c.RunEvent{Type: c.RunEventTypeStepDispatched, StepID: st.StepID, NodeID: st.NodeID}); err != nil {
				return err
			}
			out.Dispatches = append(out.Dispatches, c.Dispatched{StepID: st.StepID, ExecutionID: job.ExecutionID, JobID: job.JobID, NodeID: st.NodeID, Attempt: req.Attempt})
			nodes = append(nodes, st.NodeID)
		}
		if r.Status == c.RunStatusReady {
			if _, err := tx.Exec(ctx, `UPDATE fleet.runs SET status = 'active', updated_at = $2 WHERE run_id = $1`, r.RunID, now); err != nil {
				return fmt.Errorf("activate run: %w", err)
			}
		}
		resp, err := json.Marshal(out)
		if err != nil {
			return fmt.Errorf("marshal dispatch: %w", err)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO fleet.dispatches (dispatch_id, run_id, request_sha256, response, created_at)
			VALUES ($1, $2, $3, $4, $5)`, req.DispatchID, runID, sum, json.RawMessage(resp), now); err != nil {
			return fmt.Errorf("store dispatch: %w", err)
		}
		return nil
	})
	if err != nil {
		return c.DispatchResponse{}, err
	}
	for _, n := range nodes {
		s.waiters.wake(n)
	}
	return out, nil
}

// NextJob is C9 GET /jobs/next: the node's oldest queued job, marked delivered, or nil after
// waiting up to wait. A delivered job is never delivered again (the node would refuse it as
// replayed); if the node loses it, the deadline turns it into a timed_out result.
func (s *Service) NextJob(ctx context.Context, nodeID string, wait time.Duration) ([]byte, error) {
	if wait > MaxWait {
		wait = MaxWait
	}
	deadline := time.Now().Add(wait)
	for {
		ch := s.waiters.channel(nodeID)
		job, err := s.claimJob(ctx, nodeID)
		if err != nil || job != nil {
			return job, err
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return nil, nil
		}
		t := time.NewTimer(min(remaining, time.Second))
		select {
		case <-ctx.Done():
			t.Stop()
			return nil, nil
		case <-ch:
		case <-t.C:
		}
		t.Stop()
	}
}

func (s *Service) claimJob(ctx context.Context, nodeID string) ([]byte, error) {
	var signed []byte
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var id, body string
		err := tx.QueryRow(ctx, `SELECT job_id, signed_job FROM fleet.jobs WHERE node_id = $1 AND state = 'queued'
			ORDER BY created_at, job_id LIMIT 1 FOR UPDATE SKIP LOCKED`, nodeID).Scan(&id, &body)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("claim job: %w", err)
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet.jobs SET state = 'delivered', delivered_at = $2 WHERE job_id = $1`, id, s.clock.Now()); err != nil {
			return fmt.Errorf("mark job delivered: %w", err)
		}
		signed = []byte(body)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return signed, nil
}
