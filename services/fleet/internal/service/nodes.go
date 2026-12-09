package service

import (
	"context"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/apierr"
	"nexus.local/fleet/internal/clock"
	"nexus.local/fleet/internal/pki"
)

// NodeList is the C8 GET /nodes answer.
type NodeList struct {
	Items []c.NodeInfo `json:"items"`
}

// SandboxResponse is the C8 POST /sites/{siteId}/sandbox answer.
type SandboxResponse struct {
	Nodes []c.NodeInfo `json:"nodes"`
}

const nodeCols = `node_id, name, kind, site_id, region, grid_zone, environments, power_idle_w, power_max_w,
	cost_per_hour, capabilities, agent_version, services, load1, running, reported_status, drain, last_heartbeat_at`

// nodeStatus: offline 30 s after the last heartbeat (or before the first), draining when the
// fleet or the node says so, otherwise online.
func nodeStatus(last *time.Time, drain bool, reported string, now time.Time) c.NodeStatus {
	switch {
	case last == nil || now.Sub(*last) > OfflineAfter:
		return c.NodeStatusOffline
	case drain || reported == "draining":
		return c.NodeStatusDraining
	default:
		return c.NodeStatusOnline
	}
}

// servicesFor keeps what a site may see: its own entries; on its own enrolled nodes also
// entries with no site.
func servicesFor(all []c.NodeService, kind, siteID string) []c.NodeService {
	out := []c.NodeService{}
	for _, sv := range all {
		if (sv.SiteID != nil && *sv.SiteID == siteID) || (sv.SiteID == nil && kind == "enrolled") {
			out = append(out, sv)
		}
	}
	return out
}

func (s *Service) queryNodes(ctx context.Context, siteID, where string, args ...any) ([]c.NodeInfo, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+nodeCols+` FROM fleet.nodes WHERE revoked_at IS NULL AND (`+where+`) ORDER BY name, node_id`, args...)
	if err != nil {
		return nil, fmt.Errorf("list nodes: %w", err)
	}
	defer rows.Close()
	now := s.clock.Now()
	items := []c.NodeInfo{}
	for rows.Next() {
		var (
			n                c.NodeInfo
			caps, svcs       []byte
			reported         string
			drain            bool
			last             *time.Time
			idle, max, price float64
		)
		if err := rows.Scan(&n.NodeID, &n.Name, &n.Kind, &n.SiteID, &n.Region, &n.GridZone, &n.Environments,
			&idle, &max, &price, &caps, &n.AgentVersion, &svcs, &n.Load1, &n.Running, &reported, &drain, &last); err != nil {
			return nil, fmt.Errorf("list nodes: %w", err)
		}
		if err := json.Unmarshal(caps, &n.Capabilities); err != nil {
			return nil, fmt.Errorf("node %s capabilities: %w", n.NodeID, err)
		}
		var all []c.NodeService
		if err := json.Unmarshal(svcs, &all); err != nil {
			return nil, fmt.Errorf("node %s services: %w", n.NodeID, err)
		}
		n.Services = servicesFor(all, n.Kind, siteID)
		n.Power = c.NodePower{IdleW: idle, MaxW: max}
		n.CostPerHour = c.Money{Amount: price, Currency: "USD"}
		n.Status = nodeStatus(last, drain, reported, now)
		n.LastHeartbeatAt = clock.FormatPtr(last)
		if n.Environments == nil {
			n.Environments = []string{}
		}
		if n.Capabilities.Managers == nil {
			n.Capabilities.Managers = []string{}
		}
		if n.Capabilities.Runtimes == nil {
			n.Capabilities.Runtimes = []string{}
		}
		items = append(items, n)
	}
	return items, rows.Err()
}

// ListNodes is C8 GET /nodes?siteId=: the shared sandbox nodes plus the site's enrolled nodes.
func (s *Service) ListNodes(ctx context.Context, siteID string) (NodeList, error) {
	if !ValidSiteID(siteID) {
		return NodeList{}, apierr.Invalid("siteId is missing or malformed", nil)
	}
	items, err := s.queryNodes(ctx, siteID, `kind = 'sandbox' OR site_id = $1`, siteID)
	if err != nil {
		return NodeList{}, err
	}
	return NodeList{Items: items}, nil
}

// AttachSandbox is C8 POST /sites/{siteId}/sandbox. It records the site's sandbox baseline and
// services and answers with the sandbox nodes. Safe to repeat; 409 (retryable) while a delete
// of the site still runs (E7.7). The fleet never deploys the baseline itself (D16).
func (s *Service) AttachSandbox(ctx context.Context, siteID string, raw []byte) (SandboxResponse, error) {
	if !ValidSiteID(siteID) {
		return SandboxResponse{}, apierr.Invalid("siteId is missing or malformed", nil)
	}
	var req c.SandboxRequest
	if err := decodeStrict(raw, &req); err != nil {
		return SandboxResponse{}, invalidJSON(err)
	}
	if len(req.Baseline) > 200 || len(req.Services) > 100 {
		return SandboxResponse{}, apierr.Invalid("too many baseline entries or services", nil)
	}
	for _, b := range req.Baseline {
		if b.Service == "" || b.Version == "" || !envNameRe.MatchString(b.Environment) {
			return SandboxResponse{}, apierr.Invalid("every baseline entry needs a service, a version and an environment", nil)
		}
	}
	for _, sv := range req.Services {
		if sv.Name == "" {
			return SandboxResponse{}, apierr.Invalid("every service needs a name", nil)
		}
	}
	if req.Baseline == nil {
		req.Baseline = []c.BaselineEntry{}
	}
	if req.Services == nil {
		req.Services = []c.ServiceSpec{}
	}
	baseline, err := json.Marshal(req.Baseline)
	if err != nil {
		return SandboxResponse{}, fmt.Errorf("marshal baseline: %w", err)
	}
	services, err := json.Marshal(req.Services)
	if err != nil {
		return SandboxResponse{}, fmt.Errorf("marshal services: %w", err)
	}
	now := s.clock.Now()
	var got string
	err = s.pool.QueryRow(ctx, `INSERT INTO fleet.sites (site_id, sandbox_attached_at, baseline, services, created_at, updated_at)
		VALUES ($1, $2, $3, $4, $2, $2)
		ON CONFLICT (site_id) DO UPDATE SET sandbox_attached_at = COALESCE(fleet.sites.sandbox_attached_at, EXCLUDED.sandbox_attached_at),
			baseline = EXCLUDED.baseline, services = EXCLUDED.services, updated_at = EXCLUDED.updated_at
		WHERE fleet.sites.deleting_since IS NULL
		RETURNING site_id`, siteID, now, json.RawMessage(baseline), json.RawMessage(services)).Scan(&got)
	if errors.Is(err, pgx.ErrNoRows) {
		return SandboxResponse{}, apierr.RetryableConflict("site_deleting", "A delete of this site is still running; try again shortly.")
	}
	if err != nil {
		return SandboxResponse{}, fmt.Errorf("attach sandbox: %w", err)
	}
	nodes, err := s.queryNodes(ctx, siteID, `kind = 'sandbox'`)
	if err != nil {
		return SandboxResponse{}, err
	}
	return SandboxResponse{Nodes: nodes}, nil
}

// EnrolmentTokenPrefix marks fleet enrolment tokens so scanners and the redactor recognise them.
const EnrolmentTokenPrefix = "nxe_"

// CreateEnrolmentToken is C8 POST /sites/{siteId}/enrolment-tokens: a one-time token valid for
// at most 24 h. Only its SHA-256 is stored; the token itself is returned once.
func (s *Service) CreateEnrolmentToken(ctx context.Context, siteID string, raw []byte) (c.EnrolmentTokenResponse, error) {
	if !ValidSiteID(siteID) {
		return c.EnrolmentTokenResponse{}, apierr.Invalid("siteId is missing or malformed", nil)
	}
	var req c.EnrolmentTokenRequest
	if err := decodeStrict(raw, &req); err != nil {
		return c.EnrolmentTokenResponse{}, invalidJSON(err)
	}
	if err := validateTokenRequest(req); err != nil {
		return c.EnrolmentTokenResponse{}, err
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return c.EnrolmentTokenResponse{}, fmt.Errorf("token randomness: %w", err)
	}
	token := EnrolmentTokenPrefix + c.B64URL.EncodeToString(secret)
	now := s.clock.Now()
	expires := now.Add(time.Duration(req.TtlSec) * time.Second)
	var name *string
	if req.Name != "" {
		name = &req.Name
	}
	err := s.tx(ctx, func(tx pgx.Tx) error {
		var deleting *time.Time
		err := tx.QueryRow(ctx, `SELECT deleting_since FROM fleet.sites WHERE site_id = $1`, siteID).Scan(&deleting)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("load site: %w", err)
		}
		if deleting != nil {
			return apierr.RetryableConflict("site_deleting", "A delete of this site is still running; try again shortly.")
		}
		_, err = tx.Exec(ctx, `INSERT INTO fleet.enrolment_tokens (token_id, token_sha256, site_id, name, region, grid_zone,
			environments, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
			c.NewID("enr", now), sha256Hex(token), siteID, name, req.Region, req.GridZone, req.Environments, expires, now)
		if err != nil {
			return fmt.Errorf("store enrolment token: %w", err)
		}
		return nil
	})
	if err != nil {
		return c.EnrolmentTokenResponse{}, err
	}
	fp := s.ca.Fingerprint()
	return c.EnrolmentTokenResponse{
		Token: token, ExpiresAt: clock.Format(expires), FleetURL: s.nodeAPIURL, CaFingerprint: fp,
		InstallCommand: InstallCommand(s.nodeAPIURL, fp, token, req.Name),
	}, nil
}

func validateTokenRequest(req c.EnrolmentTokenRequest) error {
	switch {
	case req.TtlSec < 60 || req.TtlSec > 86400:
		return apierr.Invalid("ttlSec must be between 60 and 86400", nil)
	case req.Name != "" && !nodeNameRe.MatchString(req.Name):
		return apierr.Invalid("name must be 1-64 letters, digits, dots, dashes or underscores", nil)
	case !labelRe.MatchString(req.Region) || !labelRe.MatchString(req.GridZone):
		return apierr.Invalid("region and gridZone are required labels", nil)
	case len(req.Environments) != 1:
		// D28: the node's inventory doesn't say which environment an instance serves, so a node
		// serves exactly one environment. Enrol one node per environment.
		return apierr.Invalid("environments must name exactly one environment: enrol one node per environment", nil)
	}
	seen := map[string]bool{}
	for _, e := range req.Environments {
		if !envNameRe.MatchString(e) || seen[e] {
			return apierr.Invalid("environments must be distinct lowercase names", map[string]any{"environment": e})
		}
		seen[e] = true
	}
	return nil
}

func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

// InstallCommand is the one line an admin runs on a server to install the agent and enrol it.
// The values are passed as environment variables to the agent's installer (deploy/onprem).
func InstallCommand(fleetURL, fingerprint, token, name string) string {
	parts := []string{"sudo", "env",
		"NEXUS_FLEET_URL=" + shellQuote(fleetURL),
		"NEXUS_CA_FINGERPRINT=" + shellQuote(fingerprint),
		"NEXUS_ENROL_TOKEN=" + shellQuote(token)}
	if name != "" {
		parts = append(parts, "NEXUS_NODE_NAME="+shellQuote(name))
	}
	return strings.Join(append(parts, "sh", "install.sh"), " ")
}

// errBadToken is deliberately the same for unknown, used, expired and voided tokens.
func errBadToken() error {
	return apierr.Unauthenticated("The enrolment token is not valid, was already used or has expired.")
}

// Enrol is C9 POST /enrol. The token is either the development bootstrap token (sandbox nodes
// named in sandbox.json; the node keeps its nodeId across re-enrolments) or a one-time site
// token. The node sends only its public key; the fleet answers with a 30-day client certificate.
func (s *Service) Enrol(ctx context.Context, raw []byte) (c.EnrolResponse, error) {
	var req c.EnrolRequest
	if err := decodeStrict(raw, &req); err != nil {
		return c.EnrolResponse{}, invalidJSON(err)
	}
	if err := validateEnrol(req); err != nil {
		return c.EnrolResponse{}, err
	}
	pub, err := pki.ParseNodePublicKey(req.PublicKeyPEM)
	if err != nil {
		return c.EnrolResponse{}, apierr.Invalid("publicKeyPem must be an ECDSA P-256 public key", nil)
	}
	caps, err := json.Marshal(req.Capabilities)
	if err != nil {
		return c.EnrolResponse{}, fmt.Errorf("marshal capabilities: %w", err)
	}
	if s.isBootstrap(req.Token) {
		return s.enrolSandbox(ctx, req, pub, caps)
	}
	if !strings.HasPrefix(req.Token, EnrolmentTokenPrefix) {
		return c.EnrolResponse{}, errBadToken()
	}
	return s.enrolSite(ctx, req, pub, caps)
}

func validateEnrol(req c.EnrolRequest) error {
	switch {
	case len(req.Token) < 16 || len(req.Token) > 256:
		return errBadToken()
	case !nodeNameRe.MatchString(req.Name):
		return apierr.Invalid("name must be 1-64 letters, digits, dots, dashes or underscores", nil)
	case len(req.AgentVersion) > 64 || len(req.PublicKeyPEM) > 4096:
		return apierr.Invalid("agentVersion or publicKeyPem is too long", nil)
	case len(req.Capabilities.Managers) > 16 || len(req.Capabilities.Runtimes) > 16 ||
		len(req.Capabilities.Traffic) > 32 || len(req.Capabilities.Os) > 32 || len(req.Capabilities.Arch) > 32:
		return apierr.Invalid("capabilities out of range", nil)
	}
	for _, v := range append(append([]string{}, req.Capabilities.Managers...), req.Capabilities.Runtimes...) {
		if len(v) == 0 || len(v) > 32 {
			return apierr.Invalid("capabilities out of range", nil)
		}
	}
	return nil
}

// isBootstrap compares in constant time (hashes first so lengths do not leak).
func (s *Service) isBootstrap(token string) bool {
	if s.bootstrap == "" {
		return false
	}
	a := sha256.Sum256([]byte(token))
	b := sha256.Sum256([]byte(s.bootstrap))
	return subtle.ConstantTimeCompare(a[:], b[:]) == 1
}

func (s *Service) enrolResponse(nodeID string, siteID *string, region, zone string, envs []string, certPEM string) c.EnrolResponse {
	return c.EnrolResponse{
		NodeID: nodeID, SiteID: siteID, Region: region, GridZone: zone, Environments: envs,
		ClientCertPEM: certPEM, CaCertPEM: string(s.ca.CertPEM), FleetSigningKeys: s.SigningKeys(), NodeAPIURL: s.nodeAPIURL,
	}
}

func (s *Service) enrolSandbox(ctx context.Context, req c.EnrolRequest, pub *ecdsa.PublicKey, caps []byte) (c.EnrolResponse, error) {
	sb, ok := s.sandbox[req.Name]
	if !ok {
		return c.EnrolResponse{}, apierr.Forbidden("The bootstrap token only enrols the sandbox nodes listed in the fleet's sandbox file.")
	}
	now := s.clock.Now()
	var resp c.EnrolResponse
	err := s.tx(ctx, func(tx pgx.Tx) error {
		var nodeID string
		err := tx.QueryRow(ctx, `SELECT node_id FROM fleet.nodes WHERE kind = 'sandbox' AND name = $1 AND revoked_at IS NULL FOR UPDATE`, req.Name).Scan(&nodeID)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			nodeID = c.NewID("nod", now)
		case err != nil:
			return fmt.Errorf("find sandbox node: %w", err)
		}
		issued, err := s.issue(pub, nodeID, now)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO fleet.nodes (node_id, name, kind, site_id, region, grid_zone, environments,
			power_idle_w, power_max_w, cost_per_hour, capabilities, agent_version, cert_serial, cert_not_after, created_at, updated_at)
			VALUES ($1, $2, 'sandbox', NULL, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)
			ON CONFLICT (node_id) DO UPDATE SET region = EXCLUDED.region, grid_zone = EXCLUDED.grid_zone,
				environments = EXCLUDED.environments, power_idle_w = EXCLUDED.power_idle_w, power_max_w = EXCLUDED.power_max_w,
				cost_per_hour = EXCLUDED.cost_per_hour, capabilities = EXCLUDED.capabilities, agent_version = EXCLUDED.agent_version,
				cert_serial = EXCLUDED.cert_serial, cert_not_after = EXCLUDED.cert_not_after, updated_at = EXCLUDED.updated_at`,
			nodeID, req.Name, sb.Region, sb.GridZone, sb.Environments, sb.Power.IdleW, sb.Power.MaxW, sb.CostPerHour.Amount,
			json.RawMessage(caps), req.AgentVersion, issued.Serial, issued.NotAfter, now)
		if err != nil {
			return fmt.Errorf("store sandbox node: %w", err)
		}
		resp = s.enrolResponse(nodeID, nil, sb.Region, sb.GridZone, sb.Environments, string(issued.CertPEM))
		return nil
	})
	if err != nil {
		return c.EnrolResponse{}, err
	}
	s.log.Info("sandbox node enrolled", "nodeId", resp.NodeID, "name", req.Name)
	return resp, nil
}

func (s *Service) enrolSite(ctx context.Context, req c.EnrolRequest, pub *ecdsa.PublicKey, caps []byte) (c.EnrolResponse, error) {
	now := s.clock.Now()
	var resp c.EnrolResponse
	err := s.tx(ctx, func(tx pgx.Tx) error {
		var (
			tokenID, siteID, region, zone string
			name                          *string
			envs                          []string
			expires                       time.Time
			used                          *time.Time
		)
		err := tx.QueryRow(ctx, `SELECT token_id, site_id, name, region, grid_zone, environments, expires_at, used_at
			FROM fleet.enrolment_tokens WHERE token_sha256 = $1 FOR UPDATE`, sha256Hex(req.Token)).
			Scan(&tokenID, &siteID, &name, &region, &zone, &envs, &expires, &used)
		if errors.Is(err, pgx.ErrNoRows) {
			return errBadToken()
		}
		if err != nil {
			return fmt.Errorf("find enrolment token: %w", err)
		}
		if used != nil || !now.Before(expires) {
			return errBadToken()
		}
		if name != nil && *name != req.Name {
			return apierr.Forbidden("This enrolment token was issued for a different node name.")
		}
		var deleting *time.Time
		err = tx.QueryRow(ctx, `SELECT deleting_since FROM fleet.sites WHERE site_id = $1`, siteID).Scan(&deleting)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("load site: %w", err)
		}
		if deleting != nil {
			return errBadToken()
		}
		nodeID := c.NewID("nod", now)
		issued, err := s.issue(pub, nodeID, now)
		if err != nil {
			return err
		}
		// A reinstalled server enrolled under the same name replaces the old identity.
		if _, err := tx.Exec(ctx, `UPDATE fleet.nodes SET revoked_at = $3, updated_at = $3
			WHERE site_id = $1 AND name = $2 AND revoked_at IS NULL`, siteID, req.Name, now); err != nil {
			return fmt.Errorf("replace node: %w", err)
		}
		_, err = tx.Exec(ctx, `INSERT INTO fleet.nodes (node_id, name, kind, site_id, region, grid_zone, environments,
			power_idle_w, power_max_w, cost_per_hour, capabilities, agent_version, cert_serial, cert_not_after, created_at, updated_at)
			VALUES ($1, $2, 'enrolled', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14)`,
			nodeID, req.Name, siteID, region, zone, envs, s.defaults.Power.IdleW, s.defaults.Power.MaxW,
			s.defaults.CostPerHour.Amount, json.RawMessage(caps), req.AgentVersion, issued.Serial, issued.NotAfter, now)
		if err != nil {
			return fmt.Errorf("store node: %w", err)
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet.enrolment_tokens SET used_at = $2, node_id = $3 WHERE token_id = $1`,
			tokenID, now, nodeID); err != nil {
			return fmt.Errorf("use enrolment token: %w", err)
		}
		site := siteID
		resp = s.enrolResponse(nodeID, &site, region, zone, envs, string(issued.CertPEM))
		return nil
	})
	if err != nil {
		return c.EnrolResponse{}, err
	}
	s.log.Info("node enrolled", "nodeId", resp.NodeID, "name", req.Name, "siteId", *resp.SiteID)
	return resp, nil
}

func (s *Service) issue(pub *ecdsa.PublicKey, nodeID string, now time.Time) (pki.Issued, error) {
	issued, err := s.ca.IssueClientCert(pub, nodeID, now)
	if err != nil {
		return pki.Issued{}, fmt.Errorf("issue client certificate: %w", err)
	}
	return issued, nil
}

// AuthenticateNode checks an mTLS client certificate's node against the database: the node
// exists, is not revoked, the certificate is its current one and has not expired.
func (s *Service) AuthenticateNode(ctx context.Context, nodeID, serialHex string) error {
	var (
		serial   string
		notAfter time.Time
		revoked  *time.Time
	)
	err := s.pool.QueryRow(ctx, `SELECT cert_serial, cert_not_after, revoked_at FROM fleet.nodes WHERE node_id = $1`, nodeID).
		Scan(&serial, &notAfter, &revoked)
	if errors.Is(err, pgx.ErrNoRows) {
		return apierr.Unauthenticated("unknown node")
	}
	if err != nil {
		return fmt.Errorf("authenticate node: %w", err)
	}
	if revoked != nil || subtle.ConstantTimeCompare([]byte(serial), []byte(serialHex)) != 1 || !s.clock.Now().Before(notAfter) {
		return apierr.Unauthenticated("the node certificate is revoked, replaced or expired")
	}
	return nil
}

// DeleteSite is C8 DELETE /sites/{siteId}. Phase 1 marks the site as deleting (attach and new
// runs get a retryable 409), revokes its node certificates and withdraws queued jobs. Phase 2
// deletes its runs (with their jobs and events), tokens and nodes. A retry finishes the work.
func (s *Service) DeleteSite(ctx context.Context, siteID string) error {
	if !ValidSiteID(siteID) {
		return apierr.Invalid("siteId is missing or malformed", nil)
	}
	now := s.clock.Now()
	err := s.tx(ctx, func(tx pgx.Tx) error {
		if err := lockAdmission(ctx, tx); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO fleet.sites (site_id, deleting_since, created_at, updated_at) VALUES ($1, $2, $2, $2)
			ON CONFLICT (site_id) DO UPDATE SET deleting_since = COALESCE(fleet.sites.deleting_since, EXCLUDED.deleting_since),
			updated_at = EXCLUDED.updated_at`, siteID, now); err != nil {
			return fmt.Errorf("mark site deleting: %w", err)
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet.nodes SET revoked_at = $2, updated_at = $2 WHERE site_id = $1 AND revoked_at IS NULL`, siteID, now); err != nil {
			return fmt.Errorf("revoke nodes: %w", err)
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet.jobs SET state = 'withdrawn', finished_at = $2 WHERE site_id = $1 AND state = 'queued'`, siteID, now); err != nil {
			return fmt.Errorf("withdraw jobs: %w", err)
		}
		return nil
	})
	if err != nil {
		return err
	}
	err = s.tx(ctx, func(tx pgx.Tx) error {
		if err := lockAdmission(ctx, tx); err != nil {
			return err
		}
		for _, q := range []string{
			`DELETE FROM fleet.runs WHERE site_id = $1`,
			`DELETE FROM fleet.enrolment_tokens WHERE site_id = $1`,
			`DELETE FROM fleet.nodes WHERE site_id = $1`,
			`DELETE FROM fleet.sites WHERE site_id = $1`,
		} {
			if _, err := tx.Exec(ctx, q, siteID); err != nil {
				return fmt.Errorf("delete site data: %w", err)
			}
		}
		return s.admit(ctx, tx)
	})
	if err != nil {
		return err
	}
	s.log.Info("site deleted", "siteId", siteID)
	return nil
}
