# Memoria CI/CD Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every push to `master` in `erwinpangilinan-dot/memoria` is unit-tested, golden-eval'd against the live vault, and only then deployed to the VM service, with a smoke check proving the live MCP endpoint works.

**Architecture:** One GitHub Actions workflow running on a self-hosted runner registered on the VM (`memoria@192.168.1.191`, the only machine that can reach the vault and the LAN Strata embeddings endpoint). One-time history reconciliation puts GitHub and the VM checkout on the same `master` line first; then runner registration; then the pipeline assets; then the first real push is the end-to-end dry run.

**Tech Stack:** GitHub Actions (self-hosted runner + systemd unit), Docker (all test/eval runs — no Node.js on the VM host), git (rebase/FF discipline), `gh` CLI (workstation, authenticated).

**Spec:** `docs/superpowers/specs/2026-12-23-memoria-ci-cd-design.md`

## Global Constraints

- Trigger is **push to `master` only** — no PR gating (avoids fork-PR code execution on a self-hosted runner).
- **No secrets anywhere** in the workflow, committed files, or chat output. The Strata LAN values are public config; the MCP port is unauthenticated on localhost. The runner registration token is short-lived and must transit via stdin only.
- **No Node.js on the VM host** — every test/eval/smoke run happens inside the `memoria-eval` Docker image.
- Strata LAN values appear in **exactly one commented place** in the workflow (update there if Strata moves):
  `MEMORIA_EMBED_URL=http://192.168.1.97:8082/v1/embeddings`, `MEMORIA_EMBED_MODEL=qwen3-embedding-0.6b`, `MEMORIA_EMBED_DIM=1024`.
- **Red check = no deploy.** The old container keeps serving. Never force-push; never `reset --hard` on the VM outside the one-time reconciliation in Task 1.
- Concurrency: `cancel-in-progress: false` — never cancel a run mid-deploy.
- Repo paths: eval image build context is `packages/memoria-mcp` (Dockerfile.eval COPYs `package*.json src scripts eval` relative to it). VM checkout is `/home/memoria/Memory_Project`; live vault `/home/memoria/Memory_Project/vault` (container path `/app/vault`); index DB `vault/.memoria/index.db`.

## Review Focus

- **Strata endpoint down or relocated during eval** → eval step must go red with the embed error naming `MEMORIA_EMBED_URL` (embed.js already surfaces this) and the deploy step must never run. Pinned in Task 4 step (workflow ordering) — a green-path check, not a unit test.
- **VM checkout dirty on files the push touches** (its two local tweaks: `.cursor/mcp.json.example`, `systemd/memoria.service`) → `merge --ff-only` must refuse and the deploy must abort red with git's own message; the workflow contains no force/checkout-over-dirty escape. Pinned in Task 4 (exact deploy commands).
- **Smoke races the freshly rebuilt container** (compose returns before MCP listens) → flaky red on a healthy deploy. Fixed by the initialize retry in the smoke script (Task 3), verified by running it against the live service.
- **Registration token exposure** → token never in argv, logs, or chat; `config.sh --with-token` reads stdin (Task 2 exact commands).
- **Two pushes in flight** → the concurrency group serializes them; the second run waits instead of deploying over the first (Task 4 workflow block).

---

### Task 1: Reconcile the diverged histories (one-time)

GitHub `master` (6e0c049) and the VM line (…75105cf → 51f839d → 64750e6 → 4e37dae → 3f1527d) carry the same agentic-RAG work under different hashes; the tip trees are identical (verified 2026-12-23). Rebase the four VM-only commits onto `origin/master`, push (fast-forward), then realign the VM checkout.

**Files:** none (git operations only).

**Interfaces:**
- Consumes: nothing.
- Produces: `origin/master` tip = rebased `3f1527d'` line based on 6e0c049; VM checkout `master` == `origin/master`; Tasks 2–4 operate on this state.

- [ ] **Step 1: Confirm preconditions on the workstation**

```bash
cd /c/Cursor_Project/memoria
git status --short          # only the untracked design doc; worktree otherwise clean
git rev-parse origin/master # must be 6e0c049
git rev-parse 75105cf       # must exist
git log --oneline 75105cf..fix/recall-relevance-gate   # exactly 4 commits: 51f839d 64750e6 4e37dae 3f1527d
git diff --stat 75105cf origin/master                  # must be EMPTY (identical trees)
```

Expected: the `diff --stat` prints nothing. If it prints anything, STOP — the design's zero-conflict premise is void; report to the user.

- [ ] **Step 2: Rebase the four commits onto origin/master**

```bash
git rebase --onto origin/master 75105cf fix/recall-relevance-gate
git log --oneline -6
```

Expected: tip line = `3f1527d'` (new hash) → `4e37dae'` → `64750e6'` → `51f839d'` → `6e0c049`. Zero conflicts (identical base trees). If conflicts appear, STOP and report — do not resolve by guessing.

- [ ] **Step 3: Fast-forward local master and push**

```bash
git checkout master
git merge --ff-only fix/recall-relevance-gate
git push origin master
git branch -d fix/recall-relevance-gate
```

Expected: push reports a fast-forward (no `+` forced line). If GitHub rejects as non-FF, STOP — someone pushed meanwhile; report.

- [ ] **Step 4: Realign the VM checkout (stash tweaks, reset, pop)**

```bash
ssh memoria@192.168.1.191 'cd /home/memoria/Memory_Project && \
  git stash push -m "ci-reconcile local tweaks" -- .cursor/mcp.json.example systemd/memoria.service && \
  git fetch origin && \
  git reset --hard origin/master && \
  git stash pop && \
  git branch -D fix/recall-relevance-gate && \
  git log --oneline -6 && git status --short'
```

Expected: `git status --short` shows exactly ` M .cursor/mcp.json.example`, ` M systemd/memoria.service`, `?? backups/` (same as before); log shows the rebased line with 6e0c049 at base. `backups/` is untracked and untouched. Leave the VM's `2026-12-22-memoria-agentic-rag` branch alone (not in scope).

- [ ] **Step 5: Verify service health and eval green on the VM**

```bash
ssh memoria@192.168.1.191 'docker ps --format "{{.Names}} {{.Status}}" | grep memoria_service'
ssh memoria@192.168.1.191 'cd /home/memoria/Memory_Project/packages/memoria-mcp && \
  docker build -f Dockerfile.eval -t memoria-eval . >/dev/null && \
  docker run --rm -v /home/memoria/Memory_Project/vault:/vault \
    -e MEMORIA_VAULT_PATH=/vault -e MEMORIA_DB_PATH=/vault/.memoria/index.db \
    -e MEMORIA_EMBEDDINGS=auto \
    -e MEMORIA_EMBED_URL=http://192.168.1.97:8082/v1/embeddings \
    -e MEMORIA_EMBED_MODEL=qwen3-embedding-0.6b \
    -e MEMORIA_EMBED_DIM=1024 \
    memoria-eval node scripts/eval-recall.js | tail -5'
```

Expected: `memoria_service Up ...`; eval tail shows 44/44 passing. This exact command shape is reused by the workflow in Task 4.

---

### Task 2: Register the self-hosted runner on the VM (one-time)

**Files:** none on the workstation; VM gains `/home/memoria/actions-runner/` and `/etc/systemd/system/memoria-actions-runner.service`.

**Interfaces:**
- Consumes: `gh` authenticated on the workstation (repo scope).
- Produces: a runner named `memoria-vm` visible and online at `gh api repos/erwinpangilinan-dot/memoria/actions/runners`; systemd unit `memoria-actions-runner.service` (enabled, `Restart=always`). Task 4's workflow `runs-on` uses `[self-hosted, memoria-vm]`.

- [ ] **Step 1: Check VM prerequisites**

```bash
ssh memoria@192.168.1.191 'command -v curl tar bash sudo; sudo -n true && echo SUDO-OK || echo NO-SUDO'
```

Expected: all tools present. If `NO-SUDO`: STOP and report — the systemd unit cannot be installed; ask the user how to proceed (do not improvise a cron/nohup fallback silently).

- [ ] **Step 2: Generate the registration token (workstation) — never print it**

```bash
TOKEN=$(gh api repos/erwinpangilinan-dot/memoria/actions/runners/registration-token --jq .token)
TAG=$(gh api repos/actions/runner/releases/latest --jq .tag_name)   # e.g. v2.33x.y
VER=${TAG#v}
echo "runner release: $TAG"   # only the version tag is echoed, never the token
```

The token expires in ~1 hour — do Steps 3–5 promptly.

- [ ] **Step 3: Download and unpack the runner on the VM**

```bash
ssh memoria@192.168.1.191 "mkdir -p ~/actions-runner && cd ~/actions-runner && \
  curl -sL -o runner.tar.gz 'https://github.com/actions/runner/releases/download/${TAG}/actions-runner-linux-x64-${VER}.tar.gz' && \
  tar xzf runner.tar.gz && rm runner.tar.gz && ls run.sh config.sh"
```

Expected: `run.sh config.sh` listed. (If the asset 404s, re-check the tag from `gh api repos/actions/runner/releases/latest`.)

- [ ] **Step 4: Register with the token over stdin**

```bash
printf '%s' "$TOKEN" | ssh memoria@192.168.1.191 'cd ~/actions-runner && \
  ./config.sh --url https://github.com/erwinpangilinan-dot/memoria \
    --name memoria-vm --labels memoria-vm --unattended --with-token'
```

`--with-token` reads stdin, so the token never appears in argv, shell history, or `ps`. Expected: config.sh prints a success line naming the runner.

- [ ] **Step 5: Install and start the systemd unit**

```bash
ssh memoria@192.168.1.191 'sudo tee /etc/systemd/system/memoria-actions-runner.service >/dev/null' <<'EOF'
[Unit]
Description=GitHub Actions self-hosted runner (memoria-vm)
After=network-online.target
Wants=network-online.target

[Service]
User=memoria
WorkingDirectory=/home/memoria/actions-runner
ExecStart=/home/memoria/actions-runner/run.sh
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF
ssh memoria@192.168.1.191 'sudo systemctl daemon-reload && sudo systemctl enable --now memoria-actions-runner.service && \
  systemctl is-active memoria-actions-runner.service && systemctl is-enabled memoria-actions-runner.service'
```

Expected: `active` then `enabled`.

- [ ] **Step 6: Verify the runner is online from the workstation**

```bash
gh api repos/erwinpangilinan-dot/memoria/actions/runners --jq '.runners[] | {name, status, labels: [.labels[].name]}'
```

Expected: one entry `{name: "memoria-vm", status: "online", labels: ["self-hosted", "memoria-vm"]}` (GitHub adds `self-hosted` automatically; the custom label is `memoria-vm`).

---

### Task 3: Smoke script — retry-hardened, verified against the live service

**Files:**
- Create: `scripts/smoke-recall.mjs` (repo root — the root `scripts/` dir already holds deploy/tooling scripts)

**Interfaces:**
- Consumes: the live MCP service at `http://192.168.1.191:8765/mcp` (default `MEMORIA_URL`).
- Produces: `scripts/smoke-recall.mjs`, exit 0 + `SMOKE OK` on all-pass; Task 4's workflow runs it as `docker run --rm --network host -v "$GITHUB_WORKSPACE/scripts/smoke-recall.mjs:/tmp/smoke-recall.mjs:ro" -e MEMORIA_URL=http://localhost:8765/mcp memoria-eval:ci node /tmp/smoke-recall.mjs`.

The scratch version (`C:\Cursor_Project\memoria-eval-scratch\smoke-recall.mjs`) works but fails instantly if the endpoint isn't listening yet — a flaky red right after `compose up`. Add one change: retry `initialize` for up to 60s before giving up.

- [ ] **Step 1: Write `scripts/smoke-recall.mjs`** — copy the scratch file verbatim, then replace the initialize block (current lines 26–35) with:

```js
const INIT_RETRY_MS = Number(process.env.MEMORIA_SMOKE_INIT_RETRY_MS || 60_000);

async function initialize() {
  const payload = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'deploy-smoke', version: '1.0' } },
  };
  const deadline = Date.now() + INIT_RETRY_MS;
  for (;;) {
    try {
      const init = await rpc(payload);
      if (init.json.error) {
        console.error('initialize failed:', JSON.stringify(init.json.error));
        process.exit(1);
      }
      return init;
    } catch (err) {
      if (Date.now() >= deadline) {
        console.error(`MCP endpoint not reachable after ${INIT_RETRY_MS / 1000}s: ${err.message}`);
        process.exit(1);
      }
      await new Promise((r) => setTimeout(r, 3_000));
    }
  }
}

const init = await initialize();
```

Everything after (`let sid = init.sessionId;` onward) stays exactly as in the scratch file.

- [ ] **Step 2: Verify against the live service (positive path)**

```bash
cd /c/Cursor_Project/memoria && node scripts/smoke-recall.mjs
```

Expected: `tools:` line lists the 10 memoria tools, 4 × `PASS`, then `SMOKE OK`, exit 0. (Workstation reaches 192.168.1.191:8765 directly — no Docker needed for this check.)

- [ ] **Step 3: Verify the retry path (negative path)**

```bash
MEMORIA_URL=http://127.0.0.1:9/mcp MEMORIA_SMOKE_INIT_RETRY_MS=6000 node scripts/smoke-recall.mjs; echo "exit=$?"
```

Expected: after ~6s, `MCP endpoint not reachable after 6s: ...` and `exit=1`. Proves the retry loop exists and still fails honestly when the endpoint is truly dead.

- [ ] **Step 4: Commit (local only — Task 4 does the push)**

```bash
git add scripts/smoke-recall.mjs
git commit -m "test(deploy): smoke-recall MCP check with initialize retry for post-deploy race"
```

---

### Task 4: Workflow + docs, push, and watch the first run green

**Files:**
- Create: `.github/workflows/ci-cd.yml`
- Add (already on disk, uncommitted): `docs/superpowers/specs/2026-12-23-memoria-ci-cd-design.md`, `docs/superpowers/plans/2026-12-23-memoria-ci-cd.md`

**Interfaces:**
- Consumes: Task 1 (reconciled `master`), Task 2 (runner `memoria-vm` online), Task 3 (`scripts/smoke-recall.mjs` committed).
- Produces: a live pipeline; first push is the end-to-end dry run. Board card 25add80f-e82a-493d-b315-df82ae60e2e3 (Memory Project) moves to Done after the green run.

- [ ] **Step 1: Write `.github/workflows/ci-cd.yml`** with exactly this content:

```yaml
name: memoria CI/CD

# Push-to-master only (no PR gating: solo repo, and a self-hosted runner
# must not execute untrusted fork-PR code). One run at a time — never
# cancel a run mid-deploy.
on:
  push:
    branches: [master]

concurrency:
  group: memoria-ci-cd
  cancel-in-progress: false

jobs:
  test-eval-deploy-smoke:
    runs-on: [self-hosted, memoria-vm]
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4

      - name: Build eval image
        run: docker build -f packages/memoria-mcp/Dockerfile.eval -t memoria-eval:ci packages/memoria-mcp

      - name: Unit tests
        # Tests set MEMORIA_EMBEDDINGS=mock/off per file — no network, no model download.
        run: docker run --rm -v "$GITHUB_WORKSPACE/packages/memoria-mcp/test:/app/test:ro" \
          memoria-eval:ci node --test "test/**/*.test.js"

      - name: Golden eval (live vault + Strata)
        run: |
          # Strata LAN config — this is the ONE place to update if the endpoint moves.
          docker run --rm \
            -v /home/memoria/Memory_Project/vault:/vault \
            -e MEMORIA_VAULT_PATH=/vault \
            -e MEMORIA_DB_PATH=/vault/.memoria/index.db \
            -e MEMORIA_EMBEDDINGS=auto \
            -e MEMORIA_EMBED_URL=http://192.168.1.97:8082/v1/embeddings \
            -e MEMORIA_EMBED_MODEL=qwen3-embedding-0.6b \
            -e MEMORIA_EMBED_DIM=1024 \
            memoria-eval:ci node scripts/eval-recall.js

      - name: Deploy (ff-only into VM checkout, then rebuild)
        # The VM checkout carries two local tweaks (.cursor/mcp.json.example,
        # systemd/memoria.service). If a push touches them, merge --ff-only
        # refuses and this step goes red BEFORE the rebuild — old container
        # keeps serving. Never force this.
        run: |
          git -C /home/memoria/Memory_Project fetch origin
          git -C /home/memoria/Memory_Project merge --ff-only "$GITHUB_SHA"
          cd /home/memoria/Memory_Project && docker compose up -d --build

      - name: Smoke live MCP
        # --network host so localhost:8765 is the VM's own service port.
        run: docker run --rm --network host \
          -v "$GITHUB_WORKSPACE/scripts/smoke-recall.mjs:/tmp/smoke-recall.mjs:ro" \
          -e MEMORIA_URL=http://localhost:8765/mcp \
          memoria-eval:ci node /tmp/smoke-recall.mjs
```

- [ ] **Step 2: Sanity-check the YAML parses**

```bash
cd /c/Cursor_Project/memoria && node -e "const yaml=require('js-yaml')" 2>/dev/null || python -c "import yaml,sys; yaml.safe_load(open('.github/workflows/ci-cd.yml')); print('YAML OK')"
```

Expected: `YAML OK` (use whichever parser exists; if neither, eyeball via `gh api` dry validation is not available — then rely on Step 3's run to surface syntax errors, which GitHub reports immediately in the UI).

- [ ] **Step 3: Commit docs + workflow, then push (this push IS the dry run)**

```bash
git add .github/workflows/ci-cd.yml docs/superpowers/specs/2026-12-23-memoria-ci-cd-design.md docs/superpowers/plans/2026-12-23-memoria-ci-cd.md
git commit -m "ci: self-hosted runner pipeline — unit tests, golden eval, ff-only deploy, MCP smoke"
git push origin master
```

Expected: push accepted (FF). The pushed commit changes only `.github/`, `docs/`, `scripts/` — none of the VM's two tweaked files — so the deploy merge will not refuse.

- [ ] **Step 4: Watch the first run to completion**

```bash
gh run list --repo erwinpangilinan-dot/memoria --limit 3
gh run watch <id-from-above> --repo erwinpangilinan-dot/memoria --exit-status
```

Expected: all six steps green — Build eval image, Unit tests (81 passing), Golden eval (44/44), Deploy, Smoke (`SMOKE OK`). A red run means: read the failing step's log, fix forward (the old container is still serving), and re-run. Do not declare success on a red run.

- [ ] **Step 5: Confirm the deploy actually landed on the VM**

```bash
ssh memoria@192.168.1.191 'cd /home/memoria/Memory_Project && git log --oneline -2 && git status --short && docker ps --format "{{.Names}} {{.Status}}" | grep memoria_service'
```

Expected: VM HEAD = the ci commit; status still shows the two tweaks + `backups/`; `memoria_service Up`.

- [ ] **Step 6: Board + memory**

- Move Memory Project card `25add80f-e82a-493d-b315-df82ae60e2e3` to Done with a summary (pipeline live, first run green, reconciliation done, runner `memoria-vm` under systemd).
- Store a durable Memoria fact: CI/CD live — workflow name, runner label, the one-place Strata env note, and the "red = no deploy" semantics.