# Contributing

How we work on NEXUS: worktrees, branches, commits, pull requests, reviews, contract changes and the freeze. Getting a laptop ready is in [setup.md](setup.md); the rules for AI coding agents are in [agent.md](agent.md).

- **Trunk-based.** Short-lived branches off `main`, small pull requests, squash merges.
- **`main` always runs.** Stubs keep it runnable while real parts land. If a merge breaks it, revert first.
- **Contracts first.** A seam changes in `packages/contracts` before it changes in code.
- **One task, one branch, one worktree.** One person or one AI agent per worktree.
- **Work is tracked in Jira** on the shared site, and every branch and pull request names its work item.

## The layout

Everyone keeps the same layout. The examples use `~/code`; any parent folder works.

```text
~/code/
├── nexus/                    main checkout: always on main, never edited
└── nexus-wt/
    ├── m2-policy-engine/     one worktree per task branch
    ├── m1-issue-panel/
    └── review-142/           a throwaway worktree for reviewing pull request 142
```

- **The main checkout** only ever runs `git pull --ff-only` and `git worktree` commands. You never edit, build or run sessions in it, so it is always a clean copy of `main`.
- **A worktree's folder** is its branch name with `/` replaced by `-`: branch `m2/policy-engine` lives in `nexus-wt/m2-policy-engine`.
- **A branch can be checked out in one worktree at a time.** Git enforces this.
- **Each worktree has its own** `node_modules`, build output and, with SecretSpec's dotenv provider, `.env`.

Why worktrees: switching tasks never needs a stash, reviewing a pull request never disturbs your work, and each AI agent gets a folder of its own.

## Start a task

1. Find or create the work item in the build's Jira project, and note its key.
2. Update `main` and create the worktree from it:

   ```bash
   cd ~/code/nexus && git pull --ff-only
   ```

   ```bash
   git worktree add --no-track -b m2/policy-engine ../nexus-wt/m2-policy-engine origin/main
   ```

   `--no-track` keeps the new branch from tracking `origin/main`, so your first push creates a branch of the same name on GitHub.
3. Get the worktree ready:

   ```bash
   cd ../nexus-wt/m2-policy-engine && nvm use && npm install
   ```

   Then check your values are visible there ([setup.md](setup.md#every-new-worktree)).
4. Commit as you go, push, and open a draft pull request early:

   ```bash
   git push -u origin HEAD
   ```

`git worktree list` shows every worktree you have.

## Branch names

| Pattern | For | Example |
|---|---|---|
| `m<N>/<topic>` | Work in your lane | `m2/policy-engine` |
| `contracts/<topic>` | A change to `packages/contracts` | `contracts/run-logs-url` |
| `fix/<topic>` | A bug fix, and every change after the feature freeze | `fix/outbox-retry` |
| `docs/<topic>` | Documentation only | `docs/plan-dates` |
| `chore/<topic>` | Tooling, CI, dependencies | `chore/ci-go-tests` |

Topics are short, lowercase and hyphenated. You may add the Jira key after the prefix, such as `m2/NX-14-policy-engine`, using the build project's real key. With the GitHub for Jira app on the shared site, branches, commits and pull requests that carry the key show on the work item.

## Commits

We use [Conventional Commits](https://www.conventionalcommits.org/): `type(scope): summary`.

| Types | Scopes, by folder |
|---|---|
| `feat`, `fix`, `test`, `refactor`, `docs`, `chore`, `ci` | `forge` (`apps/forge`), `remote` (`apps/remote`), `ecoroute` and `ledger` (their modules in `apps/remote`), `fleet` (`services/fleet`), `node` (`node-agent`), `demo` (`demo/`), `contracts` (`packages/contracts`), `scripts` (`scripts/`, `secretspec.toml`), `docs`, `ci` |

```text
feat(remote): check the freeze rule before residency
fix(fleet): refuse a run whose plan hash doesn't match
test(ecoroute): pin the carbon snapshot for DEMO-2
docs: add worktree clean-up steps
```

- The summary is imperative and at most 72 characters. The body says why, when it isn't obvious.
- Add the work item as a trailer: `Refs: NX-14`.
- Pull requests are squash-merged, so **the pull request title becomes the commit on `main`** and must follow the same format.

## Keep your branch current

Rebase on `main` at least once a day and before asking for review:

```bash
git fetch origin && git rebase origin/main
```

```bash
git push --force-with-lease
```

- Run `npm install` after a rebase that changed `package-lock.json`.
- On a `package-lock.json` conflict, take `main`'s copy and regenerate it: `git checkout origin/main -- package-lock.json && npm install && git add package-lock.json`, then `git rebase --continue`.
- Force-push only your own branch, only with `--force-with-lease`, and never a branch someone else is pushing to.

## Pull requests

- **Small and single-purpose.** Aim for under about 400 changed lines, not counting generated files, goldens and lockfiles. Split bigger work behind a stub or a setting.
- **Open a draft early**, and mark it ready when CI is green.
- **Title** in Conventional Commit format, since it becomes the squash commit.
- **Description:**

  ```markdown
  ## What and why

  ## Jira
  NX-14

  ## Contracts touched
  None, or the contract and a link to its contracts pull request

  ## How I tested
  - [ ] npm run check
  - [ ] npm test
  - [ ] go test ./... (Go changes)
  - [ ] npm run e2e -- --target local --scenario all (once the harness lands)
  - [ ] Live Jira smoke test (blocked until the Forge session/tunnel workflow is implemented and approved)

  ## Screenshots
  Light and dark themes, for UI changes
  ```

Before you ask for review:

- [ ] Rebased on current `origin/main`, and CI is green
- [ ] No secrets, tokens, ticket text or real customer data in code, logs, fixtures or screenshots
- [ ] Any contract change went in first, through its own contracts pull request
- [ ] Any manifest or scope change has M1's approval
- [ ] No golden `expected.json` changed, unless this is an agreed contract change that M5 approved
- [ ] [design.md](design.md) or [setup.md](setup.md) updated when behaviour, setup or commands changed
- [ ] If an AI agent wrote most of it, the description says so, so reviewers look harder at the tests

## Reviews

- Every pull request needs approval from a code owner of the files it touches; `CODEOWNERS` enforces one. Contract pull requests need more ([Contract changes](#contract-changes)).
- Review within the same working day. If you can't, say so on the pull request.
- Review behaviour as well as the diff. For anything that runs, check it out in a throwaway worktree:

  ```bash
  cd ~/code/nexus && git fetch origin pull/142/head:review/142
  ```

  ```bash
  git worktree add ../nexus-wt/review-142 review/142
  ```

  ```bash
  cd ../nexus-wt/review-142 && nvm use && npm install
  ```

  Live Forge sessions are not available in this checkout. Stop any local processes or Compose stack
  started from the review worktree before removing it. When you're done:

  ```bash
  cd ~/code/nexus && git worktree remove ../nexus-wt/review-142 && git branch -D review/142
  ```

- Approve when it does what it says, tests cover it, it follows [design.md](design.md) and the contracts, and it leaks nothing. Request changes only for real problems; prefix small suggestions with `nit:`.
- **The author merges**, with a squash merge, once it is approved and green.

## Finish a task

After the pull request merges, stop any local processes or Compose stack started from the worktree,
then:

```bash
cd ~/code/nexus && git pull --ff-only
```

```bash
git worktree remove ../nexus-wt/m2-policy-engine
```

```bash
git branch -D m2/policy-engine
```

```bash
git fetch --prune && git worktree prune
```

- `git branch -D` is needed because a squash merge doesn't put your commits on `main`, so git can't tell the branch was merged. Check the pull request shows as merged first.
- `git worktree remove` refuses while the worktree has uncommitted changes. That is the safety check: don't add `--force` unless you mean to throw them away.

## Working with AI coding agents

- **An agent gets its own worktree**, like a person. Never put two agents, or an agent and a person, in one worktree at the same time.
- **You create the worktree and start the agent inside it:**

  ```bash
  git worktree add --no-track -b m4/ledger-chain ../nexus-wt/m4-ledger-chain origin/main
  ```

  Then open the folder in your agent, or start your agent's CLI from inside it.
- **The agent follows [agent.md](agent.md).** It works only inside its worktree, never deploys outside your personal environment, never registers an app and never merges.
- **You own what it produces.** Read its diff, run the checks yourself, and open or update the pull request.

## Contract changes

The fifteen contracts are listed in [design.md](design.md#contracts). Until `packages/contracts` is scaffolded, the [build contracts](https://claude.ai/artifact/3osKv8RKNAdCoNgPPUzUt2) are the spec, and changes are agreed in comments there.

- A contract changes only through a pull request to `packages/contracts`, approved by its provider and every consumer, and merged by M2.
- A new optional field is a minor change. Renaming or removing a field, or making one required, needs a v2 beside v1 until every consumer has moved.
- Readers ignore fields they don't know, so additive changes never break anyone.
- Goldens run in CI against both the stub and the real part, so a stub that drifts from its real part fails the build.
- A bug at a seam is fixed in the contract first, then in code.

The steps:

1. Branch `contracts/<topic>`. Change the types, schemas or OpenAPI, and update the provider's stub in the same pull request so the stub always matches the contract.
2. Ask the provider and every consumer to review. `CODEOWNERS` requires only one approval, so the reviewer who merges checks that all of them approved.
3. M2 merges and tags the package, such as `contracts/v1.1.0`, following semver.
4. Then each side changes its code in its own pull request.

## Manifest, scopes and deploys

- M1 owns `apps/forge/manifest.yml`, and every change to it needs M1's approval.
- Scopes are final on Dec 10. After that, a new scope needs the whole team's agreement, because every installed site would have to upgrade. None are added after the feature freeze.
- No licensing in the manifest and no Marketplace listing before judging ends.
- Only M1 deploys `staging` and `production`. Everyone else deploys only to their personal environment on their own site ([setup.md](setup.md)).

## Keep main runnable

- Until your real part lands, the stub of each contract you provide keeps working behind its switch (`STUB_CONTEXT`, `STUB_FLEET`, `STUB_ECOROUTE`, `STUB_LEDGER`). Don't merge anything that breaks the stub path.
- Unfinished features hide behind a setting or a stub, not on a long-lived branch.
- If `main` goes red, whoever merged the breaking change reverts it through a pull request first, then fixes it. Nobody piles fixes onto a red `main`.

## Repository settings

M1 sets these up once.

**Branch protection on `main`:** pull requests required, one approval from a code owner, required CI checks, linear history, squash merging only, no force pushes, no deletion. Turn on automatic deletion of head branches after merge.

**`CODEOWNERS`** (proposed). Replace `<m1>` to `<m5>` with GitHub handles. The last matching line wins.

```text
*                               <m2>
/apps/forge/                    <m1>
/apps/forge/src/graph/          <m4>
/apps/remote/                   <m2>
/apps/remote/src/context/       <m1>
/apps/remote/src/jira-writer/   <m1>
/apps/remote/src/ecoroute/      <m4>
/apps/remote/src/ledger/        <m4>
/services/fleet/                <m3>
/node-agent/                    <m3>
/demo/                          <m5>
/packages/contracts/            <m1> <m2> <m3> <m4> <m5>
/scripts/                       <m1>
/secretspec.toml                <m1>
/.github/                       <m1> <m2>
/plan.md                        <m5>
/design.md                      <m2>
/setup.md                       <m1>
/contribution.md                <m1>
/agent.md                       <m2>
```

**Pull request template** at `.github/pull_request_template.md`, with the description shown in [Pull requests](#pull-requests).

**CI** (planned), on every pull request and every push to `main`: `npm ci`, `npm run build`, `npm run check`, `npm test`, `npm run test:scripts` when `scripts/` or `test/` change, `go test ./...` in each Go module, and the goldens against stubs. Once the real parts land, the goldens also run against them on `main`. Deploys to `staging` and `production` are a separate, manual workflow that only M1 runs.

## Freeze rules

| From | Rule |
|---|---|
| Thu Dec 10 | Scopes final. P1 work starts only after the gate passes. |
| Fri Dec 18, feature freeze | Only bug fixes, the video and the Devpost page. Every fix uses a `fix/` branch, links a Jira bug and runs all seven goldens. |
| Sun Dec 20 | Draft submitted. Merges only for bugs found in the fresh-install test. |
| Mon Dec 21, submission | No merges to `main` except emergencies that two people agree on: M1 and the Representative. |
| After submission | Production is frozen. Fixes go to staging; production only ever gets the submitted version back. |

## Licence

- The repo is Apache-2.0, like the starter. Keep the starter's `LICENSE` and notices.
- By contributing, you agree your contribution is licensed under Apache-2.0.
- Copy third-party code only under a compatible licence, keeping its notice.
- Demo assets, screenshots and the video carry no third-party trademarks, logos or copyrighted music.

## Security

- Never commit `.env`, keys or tokens. If a secret reaches git, tell M1 and rotate it at once; deleting the commit is not enough.
- Never paste tokens or ticket text into issues, pull requests or logs.
- Report a security problem to M2 directly, not in a public issue.
