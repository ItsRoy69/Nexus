// Package webhook signs and sends run events to the cloud (C8 run events): at least once,
// X-Nexus-Timestamp in Unix seconds and X-Nexus-Signature = sha256=<hex HMAC-SHA256 of
// "<timestamp>.<body>">, exactly as hmacSignature in packages/contracts/src/crypto.ts.
package webhook

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// GiveUpAfter is how long one event is retried before it is abandoned.
const GiveUpAfter = time.Hour

// Signature returns the X-Nexus-Signature value.
func Signature(secret []byte, timestamp string, body []byte) string {
	m := hmac.New(sha256.New, secret)
	m.Write([]byte(timestamp))
	m.Write([]byte("."))
	m.Write(body)
	return "sha256=" + hex.EncodeToString(m.Sum(nil))
}

// Backoff is the wait after the n-th failed attempt (n from 1): 1 s doubling to 60 s.
func Backoff(n int) time.Duration {
	if n < 1 {
		n = 1
	}
	if n > 7 {
		return time.Minute
	}
	d := time.Second << (n - 1)
	if d > time.Minute {
		return time.Minute
	}
	return d
}

// Sender posts signed events.
type Sender struct {
	client *http.Client
	secret []byte
}

// NewSender returns a Sender with a bounded timeout that never follows redirects.
func NewSender(secret string, timeout time.Duration) *Sender {
	return &Sender{
		secret: []byte(secret),
		client: &http.Client{
			Timeout: timeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
}

// ValidCallbackURL accepts absolute http(s) URLs without credentials.
func ValidCallbackURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != "" && u.User == nil
}

// ErrStatus is returned when the cloud answers with a non-2xx status.
var ErrStatus = errors.New("webhook: non-2xx status")

// Send posts one event. Only a 2xx answer counts as delivered.
func (s *Sender) Send(ctx context.Context, target string, body []byte, now time.Time) error {
	ts := strconv.FormatInt(now.Unix(), 10)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("webhook request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "nexus-fleet")
	req.Header.Set("X-Nexus-Timestamp", ts)
	req.Header.Set("X-Nexus-Signature", Signature(s.secret, ts, body))
	resp, err := s.client.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err // keep the callback URL out of stored errors and logs
		}
		return fmt.Errorf("webhook post: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return fmt.Errorf("%w %d", ErrStatus, resp.StatusCode)
	}
	return nil
}
