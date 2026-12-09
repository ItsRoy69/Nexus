package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/apierr"
	"nexus.local/fleet/internal/clock"
	"nexus.local/fleet/internal/results"
)

var nodeEventTypes = map[string]bool{
	"accepted": true, "rejected": true, "started": true, "log": true,
	"succeeded": true, "failed": true, "canceled": true,
}

const maxLinesPerNodeEvent = 500

// NodeEvents is C9 POST /jobs/{jobId}/events. Events are stored first and deduplicated by
// (jobId, seq); a terminal event becomes the attempt's ToolResult exactly once. A final report
// that arrives after the fleet already recorded a result (timeout, node offline, withdrawn) is
// kept and surfaced as a log line, never as a second result.
func (s *Service) NodeEvents(ctx context.Context, nodeID, jobID string, raw []byte) error {
	var batch c.NodeEventBatch
	if err := decodeStrict(raw, &batch); err != nil {
		return invalidJSON(err)
	}
	if len(batch.Events) == 0 || len(batch.Events) > 200 {
		return apierr.Invalid("events must hold 1 to 200 events", nil)
	}
	for _, ev := range batch.Events {
		switch {
		case ev.Seq < 1:
			return apierr.Invalid("event seq starts at 1", nil)
		case !nodeEventTypes[ev.Type]:
			return apierr.Invalid("unknown event type", nil)
		case len(ev.Lines) > maxLinesPerNodeEvent:
			return apierr.Invalid(fmt.Sprintf("an event carries at most %d lines", maxLinesPerNodeEvent), nil)
		}
	}
	sort.SliceStable(batch.Events, func(i, j int) bool { return batch.Events[i].Seq < batch.Events[j].Seq })

	return s.tx(ctx, func(tx pgx.Tx) error {
		var runID string
		err := tx.QueryRow(ctx, `SELECT run_id FROM fleet.jobs WHERE job_id = $1 AND node_id = $2`, jobID, nodeID).Scan(&runID)
		if errors.Is(err, pgx.ErrNoRows) {
			return apierr.NotFound("no such job for this node")
		}
		if err != nil {
			return fmt.Errorf("find job: %w", err)
		}
		r, err := getRun(ctx, tx, runID, true)
		if err != nil {
			return err
		}
		j, err := getJob(ctx, tx, jobID, true)
		if err != nil {
			return err
		}
		now := s.clock.Now()
		for _, ev := range batch.Events {
			// Redact before storing: job_events never holds what the redactor would remove.
			ev.Lines = s.redactor.Lines(ev.Lines)
			ev.Message = s.redactor.Line(ev.Message)
			if ev.ErrorCode = s.redactor.Line(ev.ErrorCode); len(ev.ErrorCode) > 64 {
				ev.ErrorCode = ev.ErrorCode[:64]
			}
			if ev.Output != nil {
				out, _ := s.redactor.Value(map[string]any(ev.Output)).(map[string]any)
				ev.Output = out
			}
			stored, err := json.Marshal(ev)
			if err != nil {
				return fmt.Errorf("marshal node event: %w", err)
			}
			tag, err := tx.Exec(ctx, `INSERT INTO fleet.job_events (job_id, seq, type, body, received_at)
				VALUES ($1, $2, $3, $4, $5) ON CONFLICT (job_id, seq) DO NOTHING`, jobID, ev.Seq, ev.Type, json.RawMessage(stored), now)
			if err != nil {
				return fmt.Errorf("store node event: %w", err)
			}
			if tag.RowsAffected() == 0 {
				continue // a resend
			}
			at := eventTime(ev.At, now)
			switch {
			case ev.Type == "accepted" || ev.Type == "started":
				if j.StartedAt != nil || !j.outstanding() {
					continue
				}
				j.StartedAt, j.State = &at, "started"
				if _, err := tx.Exec(ctx, `UPDATE fleet.jobs SET state = 'started', started_at = $2 WHERE job_id = $1`, jobID, at); err != nil {
					return fmt.Errorf("start job: %w", err)
				}
				if _, err := tx.Exec(ctx, `UPDATE fleet.step_states SET status = 'running', started_at = $4
					WHERE run_id = $1 AND step_id = $2 AND attempts = $3 AND status = 'dispatched'`, j.RunID, j.StepID, j.Attempt, at); err != nil {
					return fmt.Errorf("start step: %w", err)
				}
				if err := s.emit(ctx, tx, r, c.RunEvent{Type: c.RunEventTypeStepStarted, StepID: j.StepID, NodeID: j.NodeID}); err != nil {
					return err
				}
			case ev.Type == "log":
				if err := s.emitLines(ctx, tx, r, j, ev.Lines); err != nil {
					return err
				}
			case results.IsTerminal(ev.Type):
				if !j.outstanding() {
					if _, err := tx.Exec(ctx, `UPDATE fleet.jobs SET node_final_at = COALESCE(node_final_at, $2) WHERE job_id = $1`, jobID, now); err != nil {
						return fmt.Errorf("record late report: %w", err)
					}
					line := fmt.Sprintf("Late report from the node after the result was recorded: %s %s", ev.Type, s.redactor.Line(ev.ErrorCode))
					if err := s.emitLines(ctx, tx, r, j, []string{line}); err != nil {
						return err
					}
					continue
				}
				res := results.FromNodeEvent(j.facts(r), ev, now, s.redactor)
				if err := s.finishJob(ctx, tx, r, j, res, "finished", true, false); err != nil {
					return err
				}
				j.State = "finished"
			}
		}
		return nil
	})
}

func (s *Service) emitLines(ctx context.Context, tx pgx.Tx, r *runRow, j *jobRow, lines []string) error {
	for start := 0; start < len(lines); start += MaxLogLines {
		end := min(start+MaxLogLines, len(lines))
		if err := s.emit(ctx, tx, r, c.RunEvent{Type: c.RunEventTypeStepLog, StepID: j.StepID, NodeID: j.NodeID, Lines: lines[start:end]}); err != nil {
			return err
		}
	}
	return nil
}

func eventTime(at string, now time.Time) time.Time {
	t, err := clock.Parse(at)
	if err != nil {
		return now
	}
	return t.Truncate(time.Millisecond)
}

// Heartbeat is C9 POST /heartbeat: the node's load and services, the fleet's time (E7.8), the
// drain flag and the jobs the node should stop.
func (s *Service) Heartbeat(ctx context.Context, nodeID string, raw []byte) (c.HeartbeatResponse, error) {
	var hb c.HeartbeatRequest
	if err := decodeStrict(raw, &hb); err != nil {
		return c.HeartbeatResponse{}, invalidJSON(err)
	}
	switch {
	case hb.Status != "ready" && hb.Status != "busy" && hb.Status != "draining":
		return c.HeartbeatResponse{}, apierr.Invalid("status must be ready, busy or draining", nil)
	case math.IsNaN(hb.Load1) || math.IsInf(hb.Load1, 0) || hb.Load1 < 0:
		return c.HeartbeatResponse{}, apierr.Invalid("load1 must be a non-negative number", nil)
	case hb.Running < 0 || len(hb.Services) > 1000:
		return c.HeartbeatResponse{}, apierr.Invalid("running or services out of range", nil)
	case len(hb.AgentVersion) > 64:
		return c.HeartbeatResponse{}, apierr.Invalid("agentVersion is too long", nil)
	}
	if hb.Services == nil {
		hb.Services = []c.NodeService{}
	}
	services, err := json.Marshal(hb.Services)
	if err != nil {
		return c.HeartbeatResponse{}, fmt.Errorf("marshal services: %w", err)
	}
	caps, err := json.Marshal(hb.Capabilities)
	if err != nil {
		return c.HeartbeatResponse{}, fmt.Errorf("marshal capabilities: %w", err)
	}
	now := s.clock.Now()
	var drain bool
	err = s.pool.QueryRow(ctx, `UPDATE fleet.nodes SET load1 = $2, running = $3, agent_version = $4, services = $5,
		capabilities = $6, reported_status = $7, last_heartbeat_at = $8, offline_since = NULL, updated_at = $8
		WHERE node_id = $1 AND revoked_at IS NULL RETURNING drain`,
		nodeID, hb.Load1, hb.Running, hb.AgentVersion, json.RawMessage(services), json.RawMessage(caps), hb.Status, now).Scan(&drain)
	if errors.Is(err, pgx.ErrNoRows) {
		return c.HeartbeatResponse{}, apierr.Unauthenticated("unknown node")
	}
	if err != nil {
		return c.HeartbeatResponse{}, fmt.Errorf("record heartbeat: %w", err)
	}
	rows, err := s.pool.Query(ctx, `SELECT job_id FROM fleet.jobs WHERE node_id = $1 AND cancel_requested_at IS NOT NULL
		AND cancel_requested_at > $2 AND delivered_at IS NOT NULL AND node_final_at IS NULL ORDER BY job_id LIMIT 100`,
		nodeID, now.Add(-cancelHintWindow))
	if err != nil {
		return c.HeartbeatResponse{}, fmt.Errorf("load cancels: %w", err)
	}
	defer rows.Close()
	cancel := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return c.HeartbeatResponse{}, fmt.Errorf("load cancels: %w", err)
		}
		cancel = append(cancel, id)
	}
	if err := rows.Err(); err != nil {
		return c.HeartbeatResponse{}, fmt.Errorf("load cancels: %w", err)
	}
	return c.HeartbeatResponse{Drain: drain, ServerTime: clock.Format(now), CancelJobIDs: cancel}, nil
}
