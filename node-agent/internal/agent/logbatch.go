package agent

import (
	"fmt"
	"slices"
	"sync"
	"time"
)

// maxLinesPerEvent is the most lines one log event carries (C8: at most 50 per event).
const maxLinesPerEvent = 50

// logBatcher groups a step's output lines into log events: a full batch goes at once, a partial
// one after a short wait. It stops after max lines so a noisy step can't fill the disk.
type logBatcher struct {
	mu        sync.Mutex
	every     time.Duration
	max       int
	total     int
	pending   []string
	timer     *time.Timer
	closed    bool
	truncated bool
	emit      func([]string)
}

func newLogBatcher(every time.Duration, max int, emit func([]string)) *logBatcher {
	return &logBatcher{every: every, max: max, emit: emit}
}

// Add queues lines.
func (b *logBatcher) Add(lines ...string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	for _, l := range lines {
		if b.total >= b.max {
			if !b.truncated {
				b.truncated = true
				b.pending = append(b.pending, fmt.Sprintf("… output cut after %d lines", b.max))
			}
			break
		}
		b.total++
		b.pending = append(b.pending, l)
		if len(b.pending) >= maxLinesPerEvent {
			b.flushLocked()
		}
	}
	if len(b.pending) > 0 && b.timer == nil {
		b.timer = time.AfterFunc(b.every, func() {
			b.mu.Lock()
			defer b.mu.Unlock()
			b.timer = nil
			if !b.closed {
				b.flushLocked()
			}
		})
	}
}

func (b *logBatcher) flushLocked() {
	for len(b.pending) > 0 {
		n := min(maxLinesPerEvent, len(b.pending))
		chunk := slices.Clone(b.pending[:n])
		b.pending = b.pending[n:]
		b.emit(chunk)
	}
}

// Close sends what is left; later lines are ignored.
func (b *logBatcher) Close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.timer != nil {
		b.timer.Stop()
		b.timer = nil
	}
	b.flushLocked()
	b.closed = true
}
