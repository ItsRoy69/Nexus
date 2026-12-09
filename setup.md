# Setup

From an empty laptop to a NEXUS session running on your own Jira site, plus how staging and production are deployed.

There are three levels, each done once:

| Level | Who | Section |
|---|---|---|
| The team | M1, once | [One-time team setup](#one-time-team-setup-m1) |
| You | Everyone, once | [Personal setup](#personal-setup-everyone) |
| Each worktree | Everyone, for every new worktree | [Every new worktree](#every-new-worktree) |

How we branch and use worktrees is in [contribution.md](contribution.md). Commands marked **planned** depend on code that hasn't landed yet; their owner updates this file when it does.

## How environments fit together

There is **one** NEXUS Forge app, registered once by M1. Nobody else registers an app. Each developer deploys that app to a personal Forge environment and installs it on their own Jira site, so five people can deploy at once without overwriting each other.

| Where | Forge environment | Jira site | Cloud service URL | Who deploys | Used for |
|---|---|---|---|---|---|
| Your laptop | `dev-<you>`, a custom development environment | Your own site | Your session's Cloudflare Quick Tunnel | You, with `npm run session:start` | Daily work |
| Staging | `staging` | A staging site, provisioned with a separate team account | The staging cloud service | M1, from `main` | Release candidates; fixes during judging |
| Production | `production` | The shared team site, and every judge's site through the install link | The production cloud service | M1, from a tagged commit on `main` | Gates, the demo, the video, judging |

Rules that follow from this:

- A site holds one installation of the app. **Never point your personal setup at the shared site** or the staging site.
- Apps outside production can fail for anyone who isn't an app contributor, so judges and outside testers always use production.
- Forge applies a time to live to staging and development deployments from Feb 1, 2027. The judged build stays on production.

## Prerequisites

| Tool | Version | Install (macOS) | Who needs it |
|---|---|---|---|
| Node.js | 24, from `.nvmrc` | [nvm](https://github.com/nvm-sh/nvm), then `nvm install` in the repo | Everyone |
| npm | 11.17.0 | `npm install -g npm@11.17.0` | Everyone |
| Forge CLI | Latest | `npm install -g @forge/cli`, under Node 24 | Everyone |
| cloudflared | Latest | `brew install cloudflared` | Everyone |
| SecretSpec | Latest | See [secretspec.dev](https://secretspec.dev/) | Everyone |
| yq | 4.x | `brew install yq` | Everyone |
| git | Recent (2.40 or later) | `brew install git` | Everyone |
| Docker | Docker Desktop or another engine | [docker.com](https://www.docker.com/) | Everyone, once the local stack lands |
| Go | The version in each `go.mod` | `brew install go` | M3, and anyone running the fleet locally |
| shellcheck, shfmt | Latest | `brew install shellcheck shfmt` | Anyone changing `scripts/` or `test/` |
| GitHub CLI | Latest | `brew install gh` | Optional, for pull requests |

nvm installs global npm packages per Node version. If `forge` disappears after `nvm use`, install the Forge CLI again under Node 24.

## One-time team setup (M1)

Before starting, M1 does steps 1, 2, 3 and 6 of the [personal setup](#personal-setup-everyone): tools, Forge sign-in, a personal site and SecretSpec. After step 1 below, the rest happens in a worktree on a branch such as `m1/team-setup`, never in the main checkout ([contribution.md](contribution.md#the-layout)).

1. **Create the team repo** from Atlassian's [`explore-forge-remote-agent`](https://github.com/atlassian-labs/explore-forge-remote-agent) starter. Keep its `LICENSE` and notices (Apache-2.0) and its folder names, so its scripts keep working.
2. **Rename the SecretSpec project.** In `secretspec.toml`, change `[project] name` to `nexus`, so nobody's values clash with a personal copy of the starter.
3. **Register the one shared app**, once:

   ```bash
   ./scripts/register.sh
   ```

   This runs `forge register`, writes the new app's ARI into `apps/forge/manifest.yml` and stores its UUID as your `FORGE_APP_ID`. Commit the manifest change in a pull request. Running `register.sh` again would create a different app, so nobody ever runs it again. M1 then finishes the personal setup like everyone else, with M1's own site.
4. **Rename the starter's agent and keys** in the manifest to NEXUS ones. The agent's name is at most 30 characters.
5. **Share the app ID.** The UUID at the end of `ari:cloud:ecosystem::app/<uuid>` in the manifest is what everyone sets as `FORGE_APP_ID`. It isn't a secret.
6. **Add every teammate as a contributor** to the app in the [developer console](https://developer.atlassian.com/console/myapps/), with permission to deploy.
7. **Check `.gitignore`** covers `.env`, `.session/` and `node_modules/`.
8. **Protect `main` and add the repo files** described in [contribution.md](contribution.md#repository-settings): branch protection, `CODEOWNERS`, a pull request template and CI.
9. **Add pointer files for AI tools:** a `CLAUDE.md` containing the line `@agent.md`, and an `AGENTS.md` that says to read `agent.md`, so tools that load those files automatically find [agent.md](agent.md).

## Personal setup (everyone)

### 1. Install the tools

Install everything in [Prerequisites](#prerequisites).

### 2. Sign in to Forge

Create an Atlassian API token yourself at [id.atlassian.com](https://id.atlassian.com/manage-profile/security/api-tokens), then:

```bash
forge login
```

```bash
forge whoami
```

`forge whoami` should print your Atlassian account.

### 3. Get your own Jira site

```bash
forge site provision
```

This makes a free site with Jira, Confluence, Jira Service Management, Rovo and sample data. It lasts 90 days, and each account can have one active site. This site is yours: install your environment here, never on the shared site.

### 4. Get contributor access

Ask M1 to add you as a contributor to the NEXUS app (step 6 above). You need it before you can create an environment or deploy.

### 5. Clone the repo in the worktree layout

The examples use `~/code`; any folder works.

```bash
mkdir -p ~/code/nexus-wt && cd ~/code
```

```bash
git clone <team-repo-url> nexus
```

`~/code/nexus` is your main checkout. It stays on `main` and you never edit it. Your work happens in worktrees under `~/code/nexus-wt/`. Create your first one now, as shown in [contribution.md](contribution.md#start-a-task), and do the rest of this setup inside it.

### 6. Choose how SecretSpec stores your values

```bash
secretspec config global init
```

Pick the **keyring** provider. It keeps each value in your OS keychain under `secretspec/{project}/{profile}/{key}`, keyed by the project name in `secretspec.toml` rather than the folder, so every worktree on your machine sees the same values and you set them once. With the dotenv provider, values live in a git-ignored `.env` next to `secretspec.toml`, so each worktree has its own and you copy it into every new one.

Don't source `.env` yourself. Scripts read values through `scripts/env-var.sh` and set them through `scripts/env-var-set.sh`.

### 7. Create your Forge environment

Pick a short lowercase name, such as `dev-asha`:

```bash
cd apps/forge
```

```bash
forge environments create -e dev-<you>
```

```bash
forge environments list
```

`forge environments list` should now show `development`, `staging`, `production` and yours.

### 8. Set your values

From the repo root of your worktree (`cd ../..` if you're still in `apps/forge`):

```bash
./scripts/env-var-set.sh FORGE_SITE <your-site>.atlassian.net
```

```bash
./scripts/env-var-set.sh FORGE_ENVIRONMENT dev-<you>
```

```bash
./scripts/env-var-set.sh FORGE_APP_ID <shared-app-uuid>
```

The repo's Forge scripts deploy with `--environment "$FORGE_ENVIRONMENT"`, and install, upgrade and uninstall with `--site "$FORGE_SITE"` as well, so these values are what keep your work in your own environment on your own site.

| Value | What it is | Default |
|---|---|---|
| `FORGE_SITE` | Your own site's hostname | Required |
| `FORGE_ENVIRONMENT` | Your personal Forge environment | `development`; change it, because the shared `development` environment is nobody's |
| `FORGE_APP_ID` | The shared app's UUID, which the remote accepts as the Forge Invocation Token audience | Required |
| `FORGE_PRODUCT` | The Atlassian product to install into | `jira` |
| `REMOTE_BASE_URL` | Set by the session to your tunnel's URL, and reset to `https://unconfigured.invalid` when it ends | Don't set it by hand |

**Never run `./scripts/register.sh`.** It creates a new app and rewrites the manifest's app ID for everyone.

### 9. Build and test

```bash
nvm use
```

```bash
npm install
```

```bash
npm run tools:check
```

```bash
npm run build
```

```bash
npm test
```

```bash
npm run check
```

These establish your baseline. If any fail on a fresh `main`, say so in the team channel before you change anything.

### 10. Run your first session

The first deploy to a new environment may need Forge's system user change approval:

```bash
npm run session:start:approve-system-user-change
```

After that:

```bash
npm run session:start
```

The session owns the whole stack, in order:

1. Starts the remote on `localhost:3000` in watch mode. It validates Forge Invocation Tokens against `FORGE_APP_ID`.
2. Opens a Cloudflare Quick Tunnel to port 3000 and stores its URL as `REMOTE_BASE_URL`.
3. Waits until the remote answers `GET /healthz` through the tunnel.
4. Deploys the app to your environment. The manifest reads `REMOTE_BASE_URL` at deploy time.
5. Upgrades your site's installation, or installs it if there is none.
6. Holds until you press Ctrl+C, then uninstalls the app, stops the tunnel and the remote, and resets `REMOTE_BASE_URL`.

Logs go to `.session/remote.log` and `.session/tunnel.log` in your worktree; follow them with `tail -f`. Changes under `apps/remote/` rebuild and restart the remote without changing the tunnel or the installation.

**Check it works:** on your site, create a work item and assign it to the agent. You should see progress in Jira's agent panel. Until the orchestrator replaces the starter's simulator, the agent is called Agent Simulator and runs its `demo-coding` scenario.

If you change `apps/forge/manifest.yml` while a session runs, deploy and upgrade from another terminal in the same worktree:

```bash
npm run forge:deploy
```

```bash
npm run forge:upgrade
```

## Every new worktree

Each worktree has its own `node_modules`, `.session/` folder and build output.

```bash
cd ~/code/nexus-wt/<dir>
```

```bash
nvm use && npm install
```

Check that your values are visible here:

```bash
bash scripts/env-var.sh 'echo "$FORGE_SITE $FORGE_ENVIRONMENT $FORGE_APP_ID"'
```

If it prints your site, your environment and the shared app ID, you're done. If not, your SecretSpec provider stores values per folder: copy them over from your main checkout (`cp ~/code/nexus/.env .env` for dotenv) or set them again with step 8.

### Running things across worktrees

- **One session per person at a time.** A session uses port 3000, one tunnel, your environment's single installation and your one `REMOTE_BASE_URL`. Stop it with Ctrl+C, and let the teardown finish, before starting a session in another worktree.
- **While a session runs, deploy only from that worktree.** A deploy from another worktree would point your installation at a tunnel serving different code.
- **One local stack at a time.** Docker Compose names each stack after its folder, so worktrees get separate containers and volumes, but they share host ports. Run `docker compose down` in one worktree before `docker compose up` in another.

## Local stack without Jira

Everything below runs on one laptop with Docker; no Jira site, Forge CLI or Go install is needed.

### Start it

```bash
npx -y npm@11 install
```

```bash
npm run dev:secrets
```

```bash
npm run dev:up
```

`dev:secrets` writes `.env` from `.env.example` with fresh random passwords, tokens, HMAC keys and
Ed25519 seeds (mode 600, git-ignored). Re-running it keeps every value and only appends settings that
`.env.example` gained since. `dev:up` builds and starts, under the Compose project `nexus`:

| Service | What | Reachable at |
|---|---|---|
| `postgres` | Postgres 17, one schema per owner (`core`, `atlassian`, `ledger` for the cloud; `fleet` for the fleet) | `127.0.0.1:55432` |
| `cloud` | NEXUS Cloud (A2A, panel API, orchestrator and modules) in test mode | `http://localhost:8080` |
| `fleet` | Fleet service: C8 for the cloud, C9 (mTLS) for the nodes | C8 at `http://127.0.0.1:8081` (service token); C9 on the compose network only |
| `artifacts` | Serves the demo services' release tarballs | compose network only |
| `node-eu-1-a`, `node-eu-1-b`, `node-in-1-a` | Sandbox node agents (supervised runtime, development only): eu-1-a and in-1-a serve staging, eu-1-b production | dial out only |

Stop it with `npm run dev:down` (add `-v` to `docker compose down` to drop the database volume).

### Drive it

```bash
npm run e2e
```

```bash
npm run e2e -- --only DEMO-6
```

The harness plays Jira: it signs test tokens with `NEXUS_TEST_TOKEN_SECRET`, assigns the demo work
items over A2A, replies in the chat, approves or rejects in the issue panel as the requester or the
named approver, waits for real runs on the sandbox nodes, and checks every receipt and its
signature. It prints each check and writes `.nexus-dev/e2e-report.json`.

A full run takes 7 to 8 minutes. DEMO-2 and DEMO-3 each run the demo regression suite, which burns
CPU for 150 seconds so the receipt shows real measured usage. Use `--only` to run one scenario.

```bash
npm run console -w @nexus/harness
```

The local console (development only) shows the same surfaces as the Forge app — the issue panel
with live progress, plan, approval, steps and receipts; Deployments; Infrastructure; Settings — at
`http://127.0.0.1:5173`, acting as Sam (requester), Priya (approver) or Alex (Jira admin). It calls
the real panel API; the browser never sees a token.

### Switches

| Variable | Default | Effect |
|---|---|---|
| `NEXUS_TEST_MODE` | `1` | Accepts harness test tokens and records Jira comments in the local sink. The service refuses to start with it in production |
| `STUB_CONTEXT` | `1` | Fixture context reader (`demo/golden`); `0` reads Jira and Confluence REST as the requester |
| `ANTHROPIC_API_KEY` | empty | Empty runs the rule-based planner; a key uses Claude (`NEXUS_LLM_MODEL`) with per-site daily and monthly caps |
| `CARBON_SOURCE` | `replay` | Replayed carbon profiles from `demo/carbon`, labelled `replay` on plans and receipts |
| `STUB_FLEET`, `STUB_ECOROUTE`, `STUB_LEDGER` | `0` | Swap in the in-process fake fleet, first-node placement, or the in-memory ledger |

Every local implementation is named on the plans and receipts that used it.

### Tests

```bash
npm test
```

```bash
npm run check
```

```bash
npm run typecheck
```

```bash
npm run contracts:check
```

```bash
npm run go:test
```

Integration tests need a throwaway database on the Compose Postgres (`docker compose up -d postgres`
first). `scripts/test-db.sh <name>` creates it with the right roles and schemas and prints its URLs:

```bash
set -a; eval "$(scripts/test-db.sh nexus_test_local)"; set +a; npm run test:integration
```

```bash
set -a; eval "$(scripts/test-db.sh nexus_test_fleet)"; set +a; GO_MODULES=services/fleet npm run go:test
```

Go runs in the `golang:1.27` container when it is not installed; `GO_MODULES` limits a run to some
modules.

## Managed deployment

In managed mode NEXUS runs the cloud service, the fleet service and Postgres. A customer installs
the Forge app from the install link and enrols their own Linux nodes, which dial out to the fleet:
nothing ever connects in to a node. [docs/architecture.md](docs/architecture.md#deployment-modes)
draws it.

| Part | Built from | Listens on | Notes |
|---|---|---|---|
| Cloud service | `apps/remote/Dockerfile` (Node 24, non-root, read-only root file system) | HTTPS behind the host's load balancer | Applies its own migrations at start, one instance at a time (advisory lock) |
| Fleet service | `services/fleet/Dockerfile` (static Go binary on `scratch`, uid 65532) | C8 on a private network only; C9 (mTLS) public on 8443 | Applies its own migrations at start |
| Postgres 17 | Managed, with daily backups and point-in-time recovery | Private network | Two roles, each owning its schemas: `nexus_cloud` (`core`, `atlassian`, `ledger`) and `nexus_fleet` (`fleet`) |

What changes from the local stack. Every secret lives in the host's secret store and reaches the
process as an environment variable; none is in the image, the repo or the database.

| Setting | Cloud | Fleet |
|---|---|---|
| Environment | `NEXUS_ENV=production` refuses `NEXUS_TEST_MODE=1`, every `STUB_*` switch and secrets shorter than 16 characters | `FLEET_ENV=production` refuses `FLEET_BOOTSTRAP_TOKEN` and the sandbox file, and needs the node CA |
| Database | `DATABASE_URL` as `nexus_cloud`, `sslmode=require` | `FLEET_DATABASE_URL` as `nexus_fleet`, `sslmode=require` |
| Identity | `FORGE_APP_ID` (required: it verifies every Forge Invocation Token), `FORGE_JWKS_URL` | `FLEET_CA_CERT_FILE`, `FLEET_CA_KEY_FILE`: the CA that signs node certificates, mounted read-only |
| Between the two | `FLEET_URL`, `FLEET_SERVICE_TOKEN`; `NEXUS_CALLBACK_URL` for run events; `RUN_EVENTS_HMAC_SECRET` | `FLEET_SERVICE_TOKEN` and `RUN_EVENTS_HMAC_SECRET`, the same values as the cloud's |
| Signing | `LEDGER_SIGNING_SEED` (required), `LEDGER_SIGNING_KEY_ID` | `FLEET_SIGNING_SEED`, `FLEET_SIGNING_KEY_ID`; nodes pin this public key at enrolment |
| Public URLs | `NEXUS_PUBLIC_URL` | `FLEET_NODE_API_URL`, the https URL nodes dial |
| Planner | `ANTHROPIC_API_KEY`, `NEXUS_LLM_MODEL`, `NEXUS_LLM_DAILY_CALLS_PER_SITE`, `NEXUS_LLM_MONTHLY_CALLS` | |
| Carbon | `CARBON_SOURCE=replay`. No live provider adapter is bundled in this build; `live` is refused | |
| Limits | `NEXUS_WORKERS`, `NEXUS_WORK_POLL_MS` | `FLEET_MAX_CONCURRENT_RUNS`, `FLEET_SITE_MAX_CONCURRENT_RUNS` |

A release goes in this order: back up the database, deploy the fleet (its migrations run first),
then the cloud, then the Forge app (below). Both services refuse to start, and say why in one log
line, when a setting is missing or unsafe. `/healthz` answers once the process is up; readiness
(`/readyz` on the cloud, `/fleet/v1/readyz` on the fleet) once Postgres answers. Rotating `FLEET_SIGNING_SEED` needs every node to re-pin the key, so it is
done together with a node upgrade (see [Customer-managed nodes](#customer-managed-nodes-on-prem)).

## Customer-managed nodes (on-prem)

A customer's own Linux servers join NEXUS as nodes. The node agent only dials out to the fleet's
node API, so nothing has to reach the servers from outside. It runs a job only after checking the
job's Ed25519 signature, the node ID, a ±30 s time window, its replay store and the host's own
allowlist. [deploy/onprem/README.md](deploy/onprem/README.md) is the operator's guide; in short:

| Step | How |
|---|---|
| Get an enrolment token | On the NEXUS admin page in Jira, Infrastructure → Create enrolment token (Jira admins), or `POST /panel/v1/nodes/enrolment-tokens`. The answer holds a one-time token (60 s to 24 h), the fleet's node API URL, its CA fingerprint and the install command |
| Check the host | `sh install.sh --dry-run …` checks the OS, systemd, architecture, tools, runtimes, every setting and the binary's sha256, and prints the plan without changing anything |
| Install | `sudo env NEXUS_FLEET_URL=… NEXUS_CA_FINGERPRINT=… sh install.sh --token-file /root/nexus-token --services checkout --sources https://artifacts.example.com/releases/`. It installs the binary, writes the allowlist (deny by default) and `/etc/nexus/agent.env` (0600, no secrets), enrols once (the node makes its own key; the token is never written down), installs a hardened systemd unit and starts it |
| Health | `systemctl status nexus-agent`, `journalctl -u nexus-agent -f`, and `nexus-agent check`, which reports OK, WARN or FAIL for the host, allowlist, managers, runtimes, key modes, CA pin, enrolment and the fleet, and exits non-zero on a failure. When heartbeats stop, the fleet marks the node offline and reports any step it was running as unknown, never as a success |
| Settings and secrets | Settings in `/etc/nexus/agent.env`, the allowlist in `/etc/nexus/allow.yaml`, per-service secrets in `/etc/nexus/secrets/<service>.env` (0600). `sudo systemctl restart nexus-agent` after a change; a restart finishes or undoes the step in flight and keeps unsent events on disk |
| Upgrade | `sudo sh upgrade.sh --binary ./nexus-agent-linux-amd64 --sha256 <hex>` keeps the old binary and puts it back if the new one doesn't stay up; `--rollback` goes back one version |
| Uninstall | `sudo sh uninstall.sh` removes the agent and keeps the rest; `--purge --yes` also removes the workloads it created, its settings, identity and releases |

Workloads run under systemd as the `nexus-svc` user (cron only for scheduled jobs, Docker only
when allowed). The supervised process manager that the Compose sandbox nodes use is refused
outside `--dev`.

The scripts are tested in a throwaway Debian container against a fake fleet, with systemd stubbed
(`bash deploy/onprem/test/run.sh`, 157 checks). They have not been run on a real systemd host
against a real fleet yet.

Running the cloud service and the fleet in the customer's own network uses the same two images
and settings as [Managed deployment](#managed-deployment), with the customer's own Postgres, node
CA and signing keys, and their own Forge deployment pointed at their cloud URL. This build ships
no packaged installer for those two services.

## Staging and production (M1 only)

Nobody else deploys to `staging` or `production`, and nobody sets `FORGE_ENVIRONMENT` to either. M1 deploys from `main`, from a CI workflow or by hand from a clean worktree.

### The cloud service

- Runs on a container host with a stable HTTPS URL, one per environment, next to a managed Postgres with daily backups.
- The model key, HMAC secret, fleet signing key and carbon key live in the host's secret store.
- `NEXUS_TEST_MODE` is never set.

### Deploying the Forge app

`REMOTE_BASE_URL` is declared under `environment.variables` in the manifest and filled in when `forge deploy` runs, so it must be set in the shell that deploys:

```bash
cd apps/forge
```

```bash
REMOTE_BASE_URL=https://<production-cloud-host> forge deploy --environment production
```

```bash
forge install --upgrade --site <shared-site>.atlassian.net --product jira --environment production --non-interactive
```

If the deploy reports a major version, such as a scope change, stop: after Dec 10 that needs the whole team's agreement, because every installed site would have to upgrade.

Values that Forge functions read at runtime, if we ever need any, are set per environment, and each environment uses the values from its latest deploy, so deploy again after changing one:

```bash
forge variables set --environment production --encrypt <KEY> <value>
```

For CI, the Forge CLI signs in with the `FORGE_EMAIL` and `FORGE_API_TOKEN` environment variables, stored as repository secrets.

### The install link

In the developer console, open the app's **Distribution** page, edit the distribution controls, choose **Sharing** (judges are outside our organisation, so not sharing within the organisation), fill in the app details, select Jira, and copy the production installation link. Test it on a clean site before it goes on Devpost.

Never add licensing to the manifest or submit a Marketplace listing before judging ends: apps with either can't be shared by installation link.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| FIT validation fails | The remote started with a different `FORGE_APP_ID`, often one created by running `register.sh` | Set `FORGE_APP_ID` to the shared app's UUID and restart the session |
| No request reaches the remote | The session stopped, or the Quick Tunnel dropped and its URL changed | Restart the session |
| The app is still installed after a session ended | The terminal closed before teardown finished | The next session repairs it by upgrading, or run `npm run forge:uninstall` |
| Jira reaches a remote running other code | You deployed from a second worktree while a session ran in the first | Stop both, then run one session from the worktree you're working in |
| `forge` deploys to `development` or asks which environment | `FORGE_ENVIRONMENT` isn't set in this worktree | Check with `bash scripts/env-var.sh 'echo $FORGE_ENVIRONMENT'`, then set it (step 8) |
| `forge environments create` or a deploy is refused | You aren't a contributor to the app yet | Ask M1 (one-time setup, step 6) |
| Install fails because the app is already installed | The site already holds another environment of the app | Use your own site; never install on the shared or staging site |
| Port 3000 is in use | Another session, or `npm run remote:dev`, is running in another worktree | Stop it; `lsof -i :3000` shows what holds the port |
| A manifest or scope change doesn't show | The installed app wasn't upgraded | `npm run forge:deploy`, then `npm run forge:upgrade` |
| `Cannot find module` in a new worktree | `node_modules` is per worktree | `npm install` |
| The wrong Node version | `nvm use` wasn't run in this shell | `nvm use`; `node -v` should print v24 |
| Compose fails with a port already allocated | Another worktree's stack is running | `docker compose down` there first |
| You need a live streaming check | | Follow the starter's Jira streaming lifecycle smoke suite in `docs/how-to-guides/` |
