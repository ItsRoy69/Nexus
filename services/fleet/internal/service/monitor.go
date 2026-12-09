package service

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/results"
)

// RunMonitor ticks until ctx ends: admission (scheduled runs whose time came, queued runs),
// offline nodes and job deadlines.
func (s *Service) RunMonitor(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if err := s.Tick(ctx); err != nil && ctx.Err() == nil {
				s.log.Error("monitor tick failed", "error", err)
			}
		}
	}
}

// Tick runs one monitor pass.
func (s *Service) Tick(ctx context.Context) error {
	if err := s.tx(ctx, func(tx pgx.Tx) error {
		if err := lockAdmission(ctx, tx); err != nil {
			return err
		}
		return s.admit(ctx, tx)
	}); err != nil {
		return fmt.Errorf("admission: %w", err)
	}
	if err := s.detectOffline(ctx); err != nil {
		return fmt.Errorf("offline detection: %w", err)
	}
	if err := s.detectTimeouts(ctx); err != nil {
		return fmt.Errorf("timeout detection: %w", err)
	}
	return nil
}

func (s *Service) jobIDs(ctx context.Context, sql string, args ...any) ([]string, error) {
	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// detectOffline reports every outstanding job on a node that missed heartbeats for 30 s as
// unknown (uncertain): node.offline first, then step.result. Jobs nobody picked up are
// withdrawn so a returning node never runs them; picked-up jobs are flagged so a returning
// node is told to stop them.
func (s *Service) detectOffline(ctx context.Context) error {
	now := s.clock.Now()
	ids, err := s.jobIDs(ctx, `SELECT j.job_id FROM fleet.jobs j LEFT JOIN fleet.nodes n ON n.node_id = j.node_id
		WHERE j.state IN ('queued', 'delivered', 'started')
		  AND (n.node_id IS NULL OR n.revoked_at IS NOT NULL OR COALESCE(n.last_heartbeat_at, n.created_at) < $1)
		ORDER BY j.run_id, j.job_id`, now.Add(-OfflineAfter))
	if err != nil {
		return fmt.Errorf("find jobs on offline nodes: %w", err)
	}
	announced := map[string]bool{}
	for _, id := range ids {
		err := s.tx(ctx, func(tx pgx.Tx) error {
			j, r, ok, err := s.lockOutstanding(ctx, tx, id)
			if err != nil || !ok {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE fleet.nodes SET offline_since = COALESCE(offline_since, $2) WHERE node_id = $1`, j.NodeID, now); err != nil {
				return fmt.Errorf("mark node offline: %w", err)
			}
			key := r.RunID + "|" + j.NodeID
			if !announced[key] {
				if err := s.emit(ctx, tx, r, c.RunEvent{Type: c.RunEventTypeNodeOffline, NodeID: j.NodeID,
					Message: "The node missed heartbeats for 30 seconds with work outstanding."}); err != nil {
					return err
				}
			}
			state := "finished"
			if j.State == "queued" {
				state = "withdrawn"
			}
			if err := s.finishJob(ctx, tx, r, j, results.NodeOffline(j.facts(r), now), state, false, true); err != nil {
				return err
			}
			announced[key] = true
			return nil
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// detectTimeouts reports jobs with no final event by notAfter + 30 s on online nodes as
// timed_out (uncertain, retryable when idempotent) and asks the node to stop them.
func (s *Service) detectTimeouts(ctx context.Context) error {
	now := s.clock.Now()
	ids, err := s.jobIDs(ctx, `SELECT j.job_id FROM fleet.jobs j JOIN fleet.nodes n ON n.node_id = j.node_id
		WHERE j.state IN ('queued', 'delivered', 'started') AND j.not_after < $1
		  AND n.revoked_at IS NULL AND COALESCE(n.last_heartbeat_at, n.created_at) >= $2
		ORDER BY j.run_id, j.job_id`, now.Add(-TimeoutGrace), now.Add(-OfflineAfter))
	if err != nil {
		return fmt.Errorf("find late jobs: %w", err)
	}
	for _, id := range ids {
		err := s.tx(ctx, func(tx pgx.Tx) error {
			j, r, ok, err := s.lockOutstanding(ctx, tx, id)
			if err != nil || !ok {
				return err
			}
			state := "finished"
			if j.State == "queued" {
				state = "withdrawn"
			}
			return s.finishJob(ctx, tx, r, j, results.TimedOut(j.facts(r), now), state, false, true)
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// lockOutstanding locks a job's run, then the job, and reports whether it is still outstanding.
func (s *Service) lockOutstanding(ctx context.Context, tx pgx.Tx, jobID string) (*jobRow, *runRow, bool, error) {
	var runID string
	if err := tx.QueryRow(ctx, `SELECT run_id FROM fleet.jobs WHERE job_id = $1`, jobID).Scan(&runID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil, false, nil
		}
		return nil, nil, false, fmt.Errorf("find job: %w", err)
	}
	r, err := getRun(ctx, tx, runID, true)
	if errors.Is(err, errNoRun) {
		return nil, nil, false, nil
	}
	if err != nil {
		return nil, nil, false, err
	}
	j, err := getJob(ctx, tx, jobID, true)
	if errors.Is(err, errNoJob) {
		return nil, nil, false, nil
	}
	if err != nil {
		return nil, nil, false, err
	}
	return j, r, j.outstanding(), nil
}
