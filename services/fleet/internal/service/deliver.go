package service

import (
	"context"
	"fmt"
	"sync"
	"time"

	"nexus.local/fleet/internal/webhook"
)

const (
	deliverBatch       = 32
	deliverParallelism = 8
	leaseFor           = 30 * time.Second
)

// RunDeliverer sends run events until ctx ends.
func (s *Service) RunDeliverer(ctx context.Context) {
	for {
		n, err := s.DeliverOnce(ctx)
		if err != nil && ctx.Err() == nil {
			s.log.Error("event delivery failed", "error", err)
		}
		if n > 0 && err == nil {
			continue
		}
		t := time.NewTimer(500 * time.Millisecond)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-s.kick:
		case <-t.C:
		}
		t.Stop()
	}
}

type outgoing struct {
	runID    string
	seq      int64
	body     []byte
	url      string
	attempts int
	first    *time.Time
}

// DeliverOnce attempts the oldest undelivered event of each run whose retry time has come, at
// most one per run at a time (seq order per run). It returns how many it attempted.
func (s *Service) DeliverOnce(ctx context.Context) (int, error) {
	now := s.clock.Now()
	rows, err := s.pool.Query(ctx, `WITH heads AS (
			SELECT DISTINCT ON (run_id) run_id, seq, next_attempt_at, lease_until
			FROM fleet.run_events WHERE delivered_at IS NULL AND given_up_at IS NULL
			ORDER BY run_id, seq)
		SELECT run_id, seq FROM heads
		WHERE next_attempt_at <= $1 AND (lease_until IS NULL OR lease_until < $1)
		ORDER BY next_attempt_at LIMIT $2`, now, deliverBatch)
	if err != nil {
		return 0, fmt.Errorf("find events to deliver: %w", err)
	}
	type head struct {
		runID string
		seq   int64
	}
	var heads []head
	for rows.Next() {
		var h head
		if err := rows.Scan(&h.runID, &h.seq); err != nil {
			rows.Close()
			return 0, fmt.Errorf("find events to deliver: %w", err)
		}
		heads = append(heads, h)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, fmt.Errorf("find events to deliver: %w", err)
	}
	var batch []outgoing
	for _, h := range heads {
		var o outgoing
		var body string
		err := s.pool.QueryRow(ctx, `UPDATE fleet.run_events SET lease_until = $3
			WHERE run_id = $1 AND seq = $2 AND delivered_at IS NULL AND given_up_at IS NULL
			  AND (lease_until IS NULL OR lease_until < $4)
			RETURNING body, callback_url, attempts, first_attempt_at`,
			h.runID, h.seq, now.Add(leaseFor), now).Scan(&body, &o.url, &o.attempts, &o.first)
		if err != nil {
			continue // another instance took it, or it changed
		}
		o.runID, o.seq, o.body = h.runID, h.seq, []byte(body)
		batch = append(batch, o)
	}
	var wg sync.WaitGroup
	sem := make(chan struct{}, deliverParallelism)
	errs := make(chan error, len(batch))
	for _, o := range batch {
		wg.Add(1)
		sem <- struct{}{}
		go func(o outgoing) {
			defer wg.Done()
			defer func() { <-sem }()
			if err := s.deliver(ctx, o); err != nil {
				errs <- err
			}
		}(o)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		return len(batch), err
	}
	return len(batch), nil
}

func (s *Service) deliver(ctx context.Context, o outgoing) error {
	sendErr := s.sender.Send(ctx, o.url, o.body, s.clock.Now())
	now := s.clock.Now()
	first := now
	if o.first != nil {
		first = *o.first
	}
	attempts := o.attempts + 1
	if sendErr == nil {
		_, err := s.pool.Exec(ctx, `UPDATE fleet.run_events SET delivered_at = $3, attempts = $4,
			first_attempt_at = COALESCE(first_attempt_at, $3), lease_until = NULL, last_error = NULL
			WHERE run_id = $1 AND seq = $2`, o.runID, o.seq, now, attempts)
		if err != nil {
			return fmt.Errorf("record delivery: %w", err)
		}
		return nil
	}
	msg := sendErr.Error()
	if len(msg) > 300 {
		msg = msg[:300]
	}
	if now.Sub(first) >= s.giveUpAfter {
		s.log.Error("giving up on a run event", "runId", o.runID, "seq", o.seq, "attempts", attempts, "error", msg)
		_, err := s.pool.Exec(ctx, `UPDATE fleet.run_events SET given_up_at = $3, attempts = $4,
			first_attempt_at = COALESCE(first_attempt_at, $5), lease_until = NULL, last_error = $6
			WHERE run_id = $1 AND seq = $2`, o.runID, o.seq, now, attempts, first, msg)
		if err != nil {
			return fmt.Errorf("record give-up: %w", err)
		}
		return nil
	}
	_, err := s.pool.Exec(ctx, `UPDATE fleet.run_events SET attempts = $3, first_attempt_at = COALESCE(first_attempt_at, $4),
		next_attempt_at = $5, lease_until = NULL, last_error = $6 WHERE run_id = $1 AND seq = $2`,
		o.runID, o.seq, attempts, first, now.Add(webhook.Backoff(attempts)), msg)
	if err != nil {
		return fmt.Errorf("record failed delivery: %w", err)
	}
	return nil
}
