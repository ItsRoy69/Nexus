// Package fleet is the node's client for the C9 protocol: long-poll for signed jobs, report job
// events and send heartbeats, all over mTLS. The node only dials out.
package fleet

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"nexus.local/contracts"
)

// MaxJobBytes bounds a signed job's size.
const MaxJobBytes = 1 << 20

// StatusError is a non-success answer from the fleet.
type StatusError struct {
	Status  int
	Code    string
	Message string
}

func (e *StatusError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("fleet answered %d %s: %s", e.Status, e.Code, e.Message)
	}
	return fmt.Sprintf("fleet answered %d", e.Status)
}

// Permanent reports whether repeating the request can't help (a 4xx other than 408 and 429).
func (e *StatusError) Permanent() bool {
	return e.Status >= 400 && e.Status < 500 && e.Status != http.StatusRequestTimeout && e.Status != http.StatusTooManyRequests
}

// IsPermanent reports whether err is a permanent StatusError.
func IsPermanent(err error) bool {
	var se *StatusError
	return errors.As(err, &se) && se.Permanent()
}

// Client talks to /node/v1 on the fleet's node API.
type Client struct {
	base string
	hc   *http.Client
}

// New builds a client for an https base URL (for example https://fleet:8443).
func New(baseURL string, tlsCfg *tls.Config) (*Client, error) {
	u, err := url.Parse(baseURL)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return nil, fmt.Errorf("fleet URL must be https://host[:port]")
	}
	tr := &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		TLSClientConfig:     tlsCfg,
		TLSHandshakeTimeout: 10 * time.Second,
		MaxIdleConns:        4,
		IdleConnTimeout:     90 * time.Second,
		ForceAttemptHTTP2:   true,
	}
	// The routes are /node/v1/…; accept a base URL given with or without that prefix.
	path := strings.TrimSuffix(strings.TrimSuffix(u.Path, "/"), "/node/v1")
	return &Client{
		base: u.Scheme + "://" + u.Host + path,
		hc: &http.Client{
			Transport:     tr,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}, nil
}

// CloseIdle drops idle connections.
func (c *Client) CloseIdle() { c.hc.CloseIdleConnections() }

// NextJob long-polls for one signed job. ok is false when the fleet had none within wait.
func (c *Client) NextJob(ctx context.Context, wait time.Duration) (raw []byte, ok bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, wait+15*time.Second)
	defer cancel()
	q := url.Values{"wait": {strconv.Itoa(int(wait / time.Second))}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.base+"/node/v1/jobs/next?"+q.Encode(), nil)
	if err != nil {
		return nil, false, err
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return nil, false, fmt.Errorf("poll for jobs: %w", err)
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusNoContent:
		return nil, false, nil
	case http.StatusOK:
		b, err := io.ReadAll(io.LimitReader(resp.Body, MaxJobBytes+1))
		if err != nil {
			return nil, false, fmt.Errorf("read job: %w", err)
		}
		if len(b) > MaxJobBytes {
			return nil, false, errors.New("job is larger than 1 MiB")
		}
		return b, true, nil
	}
	return nil, false, statusError(resp)
}

// PostEvents reports a batch of one job's events; the fleet drops repeats by (jobId, seq).
func (c *Client) PostEvents(ctx context.Context, jobID string, batch contracts.NodeEventBatch) error {
	body, err := json.Marshal(batch)
	if err != nil {
		return fmt.Errorf("encode events: %w", err)
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+"/node/v1/jobs/"+url.PathEscape(jobID)+"/events", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.hc.Do(req)
	if err != nil {
		return fmt.Errorf("send events: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil
	}
	return statusError(resp)
}

// Heartbeat reports the node's state; the answer may ask it to drain or to stop jobs.
func (c *Client) Heartbeat(ctx context.Context, hb contracts.HeartbeatRequest) (contracts.HeartbeatResponse, error) {
	var out contracts.HeartbeatResponse
	body, err := json.Marshal(hb)
	if err != nil {
		return out, fmt.Errorf("encode heartbeat: %w", err)
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+"/node/v1/heartbeat", bytes.NewReader(body))
	if err != nil {
		return out, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.hc.Do(req)
	if err != nil {
		return out, fmt.Errorf("heartbeat: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return out, statusError(resp)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return out, fmt.Errorf("decode heartbeat answer: %w", err)
	}
	return out, nil
}

func statusError(resp *http.Response) error {
	se := &StatusError{Status: resp.StatusCode}
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	var eb contracts.ErrorBody
	if json.Unmarshal(b, &eb) == nil && eb.Error.Code != "" {
		se.Code = string(eb.Error.Code)
		se.Message = eb.Error.Message
	}
	return se
}
