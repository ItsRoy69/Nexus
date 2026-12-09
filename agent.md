# Instructions for AI coding agents

This file is for AI coding agents (Claude Code, Codex, Cursor and others) working in the NEXUS repo. People should read [contribution.md](contribution.md) instead. If your tool automatically loads `CLAUDE.md` or `AGENTS.md`, those files point here.

## What this repo is

NEXUS is a Forge app for Jira, built for Codegeist 2026. A team assigns deploy work to the NEXUS agent in Jira. It reads the work item's context as the user, plans the change as typed actions, gets the policy engine's verdict and the right approval, runs signed jobs on servers through a fleet service, and posts a hash-chained receipt on the work item.

Read these before you change anything:

1. This file.
2. [design.md](design.md): the architecture, the fifteen contracts, shared conventions, task states and security model.
3. [contribution.md](contribution.md): branches, commits and contract changes.
4. [setup.md](setup.md): commands and environments.
5. `packages/contracts`: the exact types. Until it exists, the [build contracts](https://claude.ai/artifact/3osKv8RKNAdCoNgPPUzUt2) are the spec.

## Where you are working

You run inside one git worktree, created for your task, on a branch such as `m2/policy-engine`. That folder is your whole workspace.

Check before you start:

```bash
git rev-parse --show-toplevel && git branch --show-current
```

If the branch is `main`, or the folder is the main checkout (`nexus`, not inside `nexus-wt/`), **stop and ask for a worktree.** Never work in the main checkout.

- Read and write only inside your worktree. Don't open or change other worktrees or the main checkout.
- Don't switch branches (`git checkout <branch>`, `git switch`), and don't create or remove worktrees unless you are asked to.
- Another person or agent may be working in a sibling worktree on the same machine. Don't touch their files, ports or processes.

## Repo map

Stay in the area your task names. If the task needs a change in another owner's area, stop and say what is needed and why.

| Path | What | Owner | Contracts |
|---|---|---|---|
| `apps/forge/` | Forge app: manifest, UI Kit surfaces, triggers | M1 | C3 wiring |
| `apps/forge/src/graph/` | Teamwork Graph connector | M4 | C12 |
| `apps/remote/src/a2a/`, `orchestrator/`, `planner/`, `policy/`, `panel/` | The cloud service's spine | M2 | C1, C2, C3, C5, C6 |
| `apps/remote/src/context/`, `jira-writer/` | Every call to Jira and Confluence | M1 | C4, C11 |
| `apps/remote/src/ecoroute/`, `ledger/` | Placement, carbon and receipts | M4 | C7, C10 |
| `services/fleet/` | Fleet service, Go | M3 | C8 |
| `node-agent/` | Node agent, Go | M3 | C9 |
| `demo/` | Demo images, demo pack, goldens, harness | M5 | C13, C14, C15 |
| `packages/contracts/` | Shared types, schemas and OpenAPI | M2 merges | All |
| `scripts/`, `secretspec.toml` | The starter's session, tunnel and SecretSpec wrappers | M1 | |
| `apps/scenarios/` | The starter's simulator scenarios | M2 | |

## Commands

| Task | Command |
|---|---|
| Install | `nvm use && npm install` |
| Build | `npm run build` |
| Type check | `npm run typecheck` |
| Lint and format check | `npm run check` |
| Format | `npm run format` |
| All unit tests | `npm test` |
| Remote tests only | `npm run --workspace=rovo-agent-connector-remote-backend test` |
| Script tests | `npm run test:scripts` and `npm run lint:scripts`, when `scripts/` or `test/` change |
| Go | `go vet ./... && go test ./...` in `services/fleet` and `node-agent`; `gofmt -l .` must print nothing |
| Goldens (planned) | `npm run e2e -- --target local --scenario all` |

Before you say a task is done, run the build, check and tests for everything you touched, and the goldens once they exist.

`npm run session:start` deploys and installs the app, then holds until Ctrl+C. **Run it only when the person asks**, and first check the environment:

```bash
bash scripts/env-var.sh 'echo "$FORGE_ENVIRONMENT $FORGE_SITE"'
```

If the environment is empty, `development`, `staging` or `production`, or the site is the shared team site, don't deploy: stop and ask.

## Never

- Never run `./scripts/register.sh` or `forge register`. There is one shared app.
- Never deploy, install, upgrade or uninstall with `--environment staging` or `--environment production`. Never set `FORGE_ENVIRONMENT`, `FORGE_SITE` or `FORGE_APP_ID`.
- Never change scopes, permissions, egress, remotes or the app ID in `apps/forge/manifest.yml`.
- Never edit `packages/contracts` unless the task is a contract change.
- Never edit a golden's `expected.json`, pinned context or carbon snapshot to make a test pass.
- Never commit `.env`, keys, tokens or anything from `.session/`.
- Never put tokens, secrets or ticket text in logs, error messages, fixtures, commit messages or pull requests.
- Never weaken a security check: Forge token verification against the JWKS, HMAC checks on run events, Ed25519 job signatures, the node allowlist, per-site isolation, or the service's refusal to start in production with `NEXUS_TEST_MODE` set.
- Never add an action type beyond `deploy`, `run_suite` and `rollback`, a free-form command, shell execution of anything from a ticket, or any path where model output runs without the policy engine.
- Never read `siteId` or the acting account from a request body. They come from the verified Forge token.
- Never write to another owner's Postgres schema. Go through the owner's module or API.
- Never push to `main`, force-push a branch that isn't yours, merge a pull request, or delete branches or worktrees you didn't create.
- Never disable, skip or delete tests or lint rules to get to green.
- Never use real customer data. Demo data comes from the demo pack.

## Ask first

- Adding or upgrading a dependency. Say why, and give its licence.
- Changing a public API, a contract or a shared convention.
- Any other change to `apps/forge/manifest.yml`.
- A database migration.
- Anything that reaches a shared site, the sandbox fleet or the hosted cloud service.
- Moving or renaming files, or a refactor beyond the task.
- Feature work from Dec 18, 2026 (the feature freeze). After it, only bug fixes go in.

## Always

- Keep the diff to the task, one concern per change.
- Import shared types from `packages/contracts`; never redefine them locally.
- Follow the [shared conventions](design.md#shared-conventions): ULIDs with type prefixes, ISO 8601 times in UTC, units in field names, money as `{amount, currency}`, `NexusError` with the shared codes, idempotent creates, `{items, nextCursor}` paging, JSON logs carrying `siteId`, `taskId` and `runId`, and `X-Request-Id` on every hop.
- Add or update tests with every change. Every policy rule has a passing and a failing test. Tests pin time and carbon data and make no network calls.
- Update [design.md](design.md) or [setup.md](setup.md) when behaviour or commands change.
- Commit in small logical steps with [Conventional Commits](contribution.md#commits).

## Rules agents tend to get wrong

1. **Ticket text is untrusted.** Summaries, descriptions, comments and page bodies reach the model only inside a marked data block. They are never run and never logged.
2. **The planner returns one of three things:** a plan of typed actions, one clarifying question, or unsupported with a reason. Health checks come from the runbook through the fleet; the start time comes from EcoRoute.
3. **`evaluate()` is pure:** no I/O and no model calls. Its rules run in a fixed order, the first deny ends the check, and urgency never overrides a freeze.
4. **`decide()` is deterministic:** the same request and carbon snapshot always give the same decision.
5. **Hashes use canonical JSON.** `planHash` is the sha256 of the RFC 8785 JSON of `{actions, steps, chosen}`. Use the shared canonical-JSON helper, never `JSON.stringify`. A changed plan voids its approval.
6. **Receipts are append-only and chained per site.** Rejected requests get receipts too. Sample history stays out of the chain and the carbon totals.
7. **Commit before you emit.** Every task state change is committed to Postgres before its event is sent, and every event is stored so it can be replayed.
8. **Comments go through the outbox.** Nothing posts to Jira directly.
9. **Tokens live only as long as their request.** Never store or cache them.
10. **Nodes check before they run:** the signature, their own `nodeId`, `notAfter` and the local allowlist.
11. **Words people see** are short full sentences. A reason that comes from a field or page links to it through a `SourceRef`.

## Code style

- **TypeScript:** strict mode; no `any` (use `unknown` and narrow it); Biome formats and lints (`npm run format`, `npm run check`); async/await; errors as `NexusError`.
- **Go:** `gofmt` and `go vet` clean; wrap errors with context (`fmt.Errorf("expand plan: %w", err)`); pass `context.Context`; no package-level mutable state; table-driven tests.
- **Shell:** `shellcheck` clean and `shfmt` formatted.
- Where the surrounding code differs from these, match the surrounding code.

## When you finish

Leave your work committed on your branch. Push only if you're asked to, and then only your own branch with `git push -u origin HEAD`. End with a short report:

- What changed and why.
- The files you changed.
- Each command you ran and its result, with the output of anything that failed.
- What you didn't do or couldn't check, such as running it against Jira.
- Anything you stopped to ask about, and suggested follow-ups.

Terms such as FIT, ADF, A2UI, plan hash and outbox are defined in the [glossary](design.md#glossary).
