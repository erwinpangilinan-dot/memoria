# Memoria CI/CD — self-hosted runner, eval-gated auto-deploy (2026-12-23)

## Intent

The 2026-12-23 recall-gate work needed a fully manual cycle: push the branch to
the VM, ff-merge, `docker compose up -d --build`, run the 44-case golden eval
against the live vault, and smoke the live MCP service. Make that cycle
automatic and gated: every push to `master` is unit-tested, validated against
the golden eval with real data, and only then deployed. A red check never
reaches production.

## Why a runner on the VM (not cloud CI)

The golden eval — the validation that matters for this project — needs the live
vault (16 MB, VM-only) and the Strata embeddings endpoint (192.168.1.97,
LAN-only). GitHub-hosted runners can reach neither. A self-hosted runner on the
VM solves testing and deploying with one mechanism, on the only machine that
can do both.

## Goals

- Every push to `master`: unit tests (81), golden eval (44 cases) against the
  live vault + live Strata embeddings, then container rebuild, then MCP smoke.
- Tests gate the deploy: any failure aborts before the deploy step; the old
  container keeps serving.
- GitHub is the source of truth; the VM pulls.
- Results visible in the GitHub Actions UI.

## Non-goals

- PR gating. Solo repo; the trigger is push-to-`master` only — which also
  avoids the self-hosted-runner risk of executing code from untrusted fork PRs.
- Blue/green deploys or automated rollback (see accepted risks).
- Running the eval on a schedule or per-PR.

## Constraints (verified 2026-12-23)

- The VM host has no Node.js → all test runs happen inside Docker.
- The VM checkout carries local tweaks (`.cursor/mcp.json.example` and
  `systemd/memoria.service` modified, `backups/` untracked). The deploy pull
  must tolerate them; a merge touching those files refuses → deploy aborts →
  old container keeps running (safe failure).
- Histories diverged: GitHub `master` (6e0c049) and the VM checkout (4e37dae)
  carry the same agentic-RAG work under different hashes. Verified: all six
  duplicate pairs are tree-identical, and the two tip trees (75105cf vs
  6e0c049) are identical. The VM line additionally has four commits GitHub
  never saw (51f839d, 64750e6, 4e37dae, 3f1527d). One-time reconciliation
  required.
- No secrets in the workflow: the embedding endpoint is public LAN config, and
  the smoke test hits the unauthenticated MCP port on localhost.

## Approaches

- **Chosen — self-hosted runner on the VM + one workflow** (push → test →
  eval → deploy → smoke). One extra process on the VM; everything else is
  standard GitHub Actions.
- **Rejected — cloud CI only**: cannot run the eval (vault + Strata are
  LAN-only), so the validation that defines this project stays manual. Only
  half-solves the ask.
- **Rejected — VM-side cron timer polling GitHub**: works without any GitHub
  setup, but it is not CI/CD in any recognizable sense — no check UI, polling
  lag, and it still needs a GitHub auth path from the VM. The runner gets all
  of this plus visibility for the cost of one process.

## Reconciliation (one-time, before the workflow is enabled)

1. Rebase the four VM-only commits (51f839d, 64750e6, 4e37dae, 3f1527d) onto
   `origin/master` (6e0c049). The base trees are identical, so this applies
   with zero conflicts.
2. Push the rebased `master` — a fast-forward, no force needed.
3. On the VM: stash the two local tweaks, `git reset --hard origin/master`,
   pop the stash (the rebased commits do not touch those files), and delete
   the now-stale `fix/recall-relevance-gate` branch.
4. Verify: VM checkout == GitHub master, service healthy, recall still green.

## Runner setup (one-time)

1. Generate a registration token: `gh api
   repos/erwinpangilinan-dot/memoria/actions/runners/registration-token`
   (gh is authenticated with repo scope on the workstation).
2. On the VM: download the `actions/runner` tarball, unpack to
   `/home/memoria/actions-runner`, register with label `memoria-vm`.
3. Wrap `run.sh` in a systemd unit (`Restart=always`) so the runner survives
   reboots. It runs as the `memoria` user, which already has Docker access.

## Workflow (`.github/workflows/ci-cd.yml`, trigger: push to `master`)

Runs on `[self-hosted, memoria-vm]`:

1. `actions/checkout` (the runner's own workspace, at the pushed commit).
2. Build the eval image from that checkout (`docker build -f Dockerfile.eval`).
3. Unit tests inside the image (mount the checkout's `test/`; mock embeddings,
   no model download).
4. Golden eval inside the image against
   `/home/memoria/Memory_Project/vault` with the Strata EMBED env vars
   (hardcoded LAN values in the workflow — public config, not secrets; one
   commented place to update if Strata moves).
5. Deploy: fetch + `--ff-only` merge the pushed commit into
   `/home/memoria/Memory_Project`, then `docker compose up -d --build`.
6. Smoke: `scripts/smoke-recall.mjs` (new, committed to the repo) against
   `http://localhost:8765/mcp` — both negative queries empty, both positives
   hit the right records, container healthy.

Concurrency: one deploy at a time (`cancel-in-progress: false` — never cancel
a run mid-deploy).

## Failure semantics and accepted risks

- Test or eval failure → job red, no deploy, old service keeps serving. Fix
  forward.
- Narrow window: image builds but the container fails to start → service down
  until fixed. The smoke step surfaces it in the UI; recovery is `docker compose
  up -d` after the fix. Accepted for a single-host personal service.
- The eval opens the live vault DB. In practice read-only: the constructor's
  DDL is `IF NOT EXISTS`, entity backfill is a no-op on an indexed vault, and
  `recall()` does not write. Same pattern as today's manual eval runs.
- Strata endpoint relocation → update the workflow env (one place, commented).

## Left for the implementation plan

Reconciliation commands, runner registration + systemd unit, the workflow file,
the smoke script commit, an end-to-end dry run (push a no-op commit and watch
the full cycle green), and board tracking.