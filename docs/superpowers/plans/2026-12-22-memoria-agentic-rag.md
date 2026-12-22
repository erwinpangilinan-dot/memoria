# Memoria Agentic RAG (/answer) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `memoria_answer` (MCP tool) and `POST /answer` (HTTP) that plan sub-queries from a question, loop retrieval over the existing memory store (max 3 rounds), and return a synthesized answer with validated `[n]` citations.

**Architecture:** One new module `src/answer.js` sits on top of the existing `MemoryStore.recall` / `store.entity` — zero changes to retrieval scoring. Exactly two LLM chat calls per question (plan, compose) through an injectable `chat` function; production chat is stdlib `fetch` to the OpenAI-compatible LAN Strata endpoint. The plan/compose loop is fully unit-testable with stub stores and stub chat.

**Tech Stack:** Node 22+ ESM, `node:test` + `node:assert/strict`, stdlib `fetch` + `AbortSignal.timeout`, existing `MemoryStore`, MCP SDK tool registration, `node:http` router (no new dependencies).

**Spec:** `docs/superpowers/specs/2026-12-22-memoria-agentic-rag-design.md`

## Global Constraints

- All work happens in `C:\Cursor_Project\memoria` (branch `master`) — NOT the Dashboard repo. The Bash tool's cwd resets between calls: prefix every command with `cd C:/Cursor_Project/memoria` or use absolute paths.
- Zero new dependencies. Stdlib only (`fetch`, `AbortSignal.timeout`, `node:test`).
- Env var names, exactly: `MEMORIA_LLM_BASE_URL`, `MEMORIA_LLM_MODEL`, `MEMORIA_LLM_API_KEY`.
- Defaults, exactly: base URL `http://192.168.1.97:8081/v1`, model `qwen4-35b-a3b-iq4`. API key is optional — the `Authorization: Bearer` header is sent only when the key is set.
- No changes to `store.recall` or `store.entity` scoring/behavior.
- No fallback answer when the LLM is down: the error must name the failing endpoint and the fix path (env vars / Strata running). Never a generic "fetch failed" decorated with a guessed cause.
- Every commit message ends with: `Co-Authored-By: Claude Code <noreply@anthropic.com>`
- `npm test` runs `node --test "test/**/*.test.js"` — new test files MUST be named `*.test.js` to be picked up.

## Review Focus

These are the failure modes a user of `/answer` is most likely to hit; each gets a test in the owning task:

1. LLM endpoint down/misconfigured → error names the endpoint URL and fix path (tested in Task 2).
2. LLM returns garbage instead of plan JSON → whole question used as one query; answer still works (Task 2).
3. Compose output cites `[n]` markers that don't exist → unknown markers dropped; citations contain only real referenced memories (Task 2).
4. Retrieval finds nothing → `{ answer: null, no_results: true }`, compose LLM call never made (Task 2).
5. HTTP request missing/empty `question` → 400 with `{ "error": "question is required" }`, same error shape as `/recall` (Task 3).

---

### Task 1: LLM config helpers

**Files:**
- Modify: `packages/memoria-mcp/src/config.js` (append helpers)
- Create: `packages/memoria-mcp/test/config.test.js`

**Produces (Task 2 consumes):** `llmBaseUrl(): string`, `llmModel(): string`, `llmApiKey(): string | null` exported from `src/config.js`.

- [ ] **Step 1: Write the failing test**

Create `packages/memoria-mcp/test/config.test.js`:

```js
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { llmBaseUrl, llmModel, llmApiKey } from '../src/config.js';

test('llm helpers return Strata defaults when no env is set', () => {
  assert.equal(llmBaseUrl(), 'http://192.168.1.97:8081/v1');
  assert.equal(llmModel(), 'qwen4-35b-a3b-iq4');
  assert.equal(llmApiKey(), null);
});

test('llm helpers honor env overrides', () => {
  const saved = { ...process.env };
  try {
    process.env.MEMORIA_LLM_BASE_URL = 'http://example.test:1234/v1';
    process.env.MEMORIA_LLM_MODEL = 'test-model';
    process.env.MEMORIA_LLM_API_KEY = 'secret';
    assert.equal(llmBaseUrl(), 'http://example.test:1234/v1');
    assert.equal(llmModel(), 'test-model');
    assert.equal(llmApiKey(), 'secret');
  } finally {
    process.env.MEMORIA_LLM_BASE_URL = saved.MEMORIA_LLM_BASE_URL;
    process.env.MEMORIA_LLM_MODEL = saved.MEMORIA_LLM_MODEL;
    process.env.MEMORIA_LLM_API_KEY = saved.MEMORIA_LLM_API_KEY;
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd C:/Cursor_Project/memoria/packages/memoria-mcp && node --test test/config.test.js`
Expected: FAIL — SyntaxError or assertion "export not found" (the helpers don't exist yet).

- [ ] **Step 3: Implement in `packages/memoria-mcp/src/config.js`**

Append, following the file's existing one-function-per-env-var `||`-default style:

```js
export function llmBaseUrl() {
  return process.env.MEMORIA_LLM_BASE_URL || 'http://192.168.1.97:8081/v1';
}

export function llmModel() {
  return process.env.MEMORIA_LLM_MODEL || 'qwen4-35b-a3b-iq4';
}

export function llmApiKey() {
  return process.env.MEMORIA_LLM_API_KEY || null;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd C:/Cursor_Project/memoria/packages/memoria-mcp && node --test test/config.test.js`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
cd C:/Cursor_Project/memoria
git add packages/memoria-mcp/src/config.js packages/memoria-mcp/test/config.test.js
git commit -m "feat(mcp): LLM config helpers for agentic /answer (Strata defaults)

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- packages/memoria-mcp/src/config.js packages/memoria-mcp/test/config.test.js
```

---

### Task 2: Answer engine (`src/answer.js`)

**Files:**
- Create: `packages/memoria-mcp/src/answer.js`
- Create: `packages/memoria-mcp/test/answer.test.js`

**Consumes:** `llmBaseUrl()`, `llmModel()`, `llmApiKey()` from Task 1; `extractEntities(text)` from `src/entities.js`; `store.recall(query, limit, memoryType)` and `store.entity(name)` from `src/store.js` (rows shaped `{ id, type, content, importance, vault_path, created_at, score }`).

**Produces (Task 3 consumes):**
- `answer(store, question, options = {})` → `{ question, answer, citations, rounds, queries, llm }`; when retrieval is empty: `{ question, answer: null, no_results: true, citations: [], rounds: 1, queries, llm }`. Options: `chat(messages, opts)` (injected, defaults to `chatCompletion`), `limit` (default 8, total candidate cap for compose), `maxRounds` (default 3). Throws `Error('question is required')` on empty/whitespace question (maps to HTTP 400 in Task 3).
- `chatCompletion(messages, opts = {})` → `Promise<string>`; opts: `base_url`, `model`, `api_key`, `timeout_ms`, `fetchImpl` (each defaulting from config / `LLM_TIMEOUT_MS = 180_000` / global `fetch`).

Pinned builder decisions (the spec left these to the builder):
- **Excerpt length:** 400 chars (`content.slice(0, 400)`), used in both prompts and citation records.
- **`limit` semantics:** total cap on candidates handed to compose — after dedupe, sort candidates by `score` desc, take `limit` (default 8).
- **Timeout:** 180 s per chat call (`AbortSignal.timeout`).
- **Plan/compose discrimination in tests:** the plan prompt must contain the literal word `queries`; the compose prompt must NOT. Stubs branch on this.
- **Plan prompt:** asks for strict JSON `{"queries": [...]}` with 1–4 sub-queries, ≤12 words each. Parse failure or non-array → fall back to `[question]` (whole question as one query). Clamp to 4, drop empty strings.
- **Compose prompt:** lists numbered memories (`[1]` … `[n]`, each with id, vault_path, excerpt) and requires the answer to cite with `[n]` markers.
- **Citation validation:** regex `/\[(\d+)\]/g` over the compose text; keep only markers `1..candidates.length`; drop unknowns; `citations` = only the referenced memories, ordered by first appearance; each `{ id, vault_path, score, excerpt }`.
- **Retrieval loop:** max 3 rounds. Round 1 runs all planned queries via `store.recall(q, 8)`; from the top 5 rows by score, extract entities with `extractEntities`, look up at most 3 unseen entities per round via `store.entity(name)`. Dedupe by id keeping the best score. Early stop when a round adds zero new ids. `rounds` = rounds actually executed.
- **LLM-down error:** message must contain the full `${base}/chat/completions` URL and the fix path, e.g. `` `Memoria LLM endpoint unreachable at ${url} (check Strata is running, or set MEMORIA_LLM_BASE_URL / MEMORIA_LLM_MODEL)` ``.

- [ ] **Step 1: Write the failing tests**

Create `packages/memoria-mcp/test/answer.test.js`. Test doubles:

```js
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answer } from '../src/answer.js';

const mem = (id, content, score) => ({
  id, type: 'semantic', content, importance: 'high',
  vault_path: `vault/${id}.md`, created_at: '2026-12-01T00:00:00.000Z', score,
});

function stubStore(hitsByQuery, entityHits) {
  const calls = [];
  return {
    async recall(q, limit) { calls.push(['recall', q]); return hitsByQuery[q] ?? []; },
    async entity(name) { calls.push(['entity', name]); return entityHits[name] ?? []; },
  };
}

function stubChat(planJson, composeText, log) {
  return async (messages) => {
    const text = messages.map((m) => m.content).join('\n');
    const kind = text.includes('queries') ? 'plan' : 'compose';
    log.push(kind);
    return kind === 'plan' ? planJson : composeText;
  };
}
```

Six tests:

1. **happy path** — store returns `m1`/`m2` for the planned query; compose text cites `[1]` and `[2]`. Assert: `result.answer` is the compose text; `result.queries` equals the planned queries; `result.citations[0].id === 'm1'`; `result.citations[0].vault_path` and `.score` and `.excerpt` present; `log` deep-equals `['plan', 'compose']`; `result.llm.model` is `qwen4-35b-a3b-iq4`.
2. **garbage plan JSON** — plan returns `"not json"`; store was seeded for the raw question key. Assert: `result.queries` deep-equals `[question]` and the answer still composes (log `['plan', 'compose']`).
3. **unknown citation dropped** — compose text contains `[1]` and `[3]` but only one candidate. Assert: answer keeps `[1]` semantics; `result.citations.length === 1`.
4. **empty retrieval** — store returns `[]` for every query. Assert: `result.answer === null`, `result.no_results === true`, `result.citations` deep-equals `[]`, and `log` deep-equals `['plan']` (compose never called).
5. **loop stops early** — round 1 returns a hit; round 2 (triggered only if round 1 added nothing new — so seed the stub so the second round adds no new ids) — simplest form: one query, store returns the same rows every call, and the stub chat always answers with the same plan. Assert: `result.rounds === 1` (early stop because the round added zero new ids).
6. **LLM down** — `options.chat` rejects with a network error. Assert: `await assert.rejects(answer(store, 'q'), /192\.168\.1\.97/)` — the error names the default endpoint.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd C:/Cursor_Project/memoria/packages/memoria-mcp && node --test test/answer.test.js`
Expected: FAIL — `Cannot find module '../src/answer.js'`.

- [ ] **Step 3: Implement `src/answer.js`**

Structure (~150 lines):

```js
import { llmBaseUrl, llmModel, llmApiKey } from './config.js';
import { extractEntities } from './entities.js';

const EXCERPT = 400;
const LLM_TIMEOUT_MS = 180_000;
const RECALL_LIMIT = 8;
const MAX_ROUNDS = 3;
const MAX_ENTITY_LOOKUPS = 3;
const DEFAULT_LIMIT = 8;
```

- `chatCompletion(messages, opts = {})`: resolve base/model/key/timeout/fetchImpl from opts→config→defaults; POST `${base}/chat/completions` with `{ model, messages, temperature: 0.2 }`; add `Authorization: Bearer ${key}` only when key set; `AbortSignal.timeout(ms)`; on any failure throw `` new Error(`Memoria LLM endpoint unreachable at ${url} (check Strata is running, or set MEMORIA_LLM_BASE_URL / MEMORIA_LLM_MODEL)`); return `data.choices[0].message.content`.
- `planQueries(question, chat)`: one chat call with the plan prompt (contains "queries"); `JSON.parse` in try/catch; on failure or bad shape return `[question]`; filter empty, clamp `.slice(0, 4)`.
- `retrieve(store, queries, maxRounds)`: `seen = new Map()` id→row; each round: for each query not yet run this loop shape — round 1 runs all, later rounds re-run only via entity expansion — simplest correct form: round 1 recalls all queries; extract entities from top-5 rows by score; rounds ≥2 recall nothing new directly but expand unseen entities (≤3 lookups, `store.entity(name)`); merge rows into `seen` keeping max score; if a round added zero new ids, stop; return `[...seen.values()]` and the count of rounds executed.
- `compose(question, candidates, chat)`: if `candidates.length === 0` return null WITHOUT calling chat; sort by score desc, slice to `limit`; build numbered prompt (id, vault_path, 400-char excerpt); return text.
- `validateCitations(text, candidates)`: `/\[(\d+)\]/g`; keep `1..candidates.length`; order by first appearance; map to `{ id, vault_path, score, excerpt }`.
- `answer(store, question, options = {})`: trim; throw `Error('question is required')` if empty; `chat = options.chat ?? chatCompletion`; run plan→retrieve→compose→validate; return `{ question, answer, citations, rounds, queries, llm: { base_url, model } }` (for empty retrieval: `answer: null, no_results: true, citations: []`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd C:/Cursor_Project/memoria/packages/memoria-mcp && node --test test/answer.test.js`
Expected: PASS (6 tests).

- [ ] **Step 5: Run the full suite**

Run: `cd C:/Cursor_Project/memoria/packages/memoria-mcp && npm test`
Expected: all test files PASS, no regressions.

- [ ] **Step 6: Commit**

```bash
cd C:/Cursor_Project/memoria
git add packages/memoria-mcp/src/answer.js packages/memoria-mcp/test/answer.test.js
git commit -m "feat(mcp): agentic answer engine — plan, retrieval loop, cited compose

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- packages/memoria-mcp/src/answer.js packages/memoria-mcp/test/answer.test.js
```

---

### Task 3: Wire `memoria_answer` tool + `POST /answer`

**Files:**
- Modify: `packages/memoria-mcp/src/create-server.js`
- Modify: `packages/memoria-mcp/src/http.js`

**Consumes:** `answer(store, question, options)` from Task 2; the existing `store` instance, `jsonResult`, `authorized(req)`, `readBody(req)` already in these files.

- [ ] **Step 1: Syntax-check baseline**

Run: `cd C:/Cursor_Project/memoria/packages/memoria-mcp && node --check src/create-server.js && node --check src/http.js`
Expected: no output (exit 0).

- [ ] **Step 2: Register the MCP tool in `src/create-server.js`**

Add `import { answer } from './answer.js';` and, next to the `memoria_recall` registration (same `server.tool` + zod + `jsonResult` pattern):

```js
server.tool(
  'memoria_answer',
  'Answer a question end-to-end from memory: plans sub-queries, loops retrieval, and returns a synthesized answer with citations.',
  { question: z.string(), limit: z.number().int().min(1).max(20).optional() },
  async ({ question, limit }) => jsonResult(await answer(store, question, limit ? { limit } : {})),
);
```

- [ ] **Step 3: Add the HTTP route in `src/http.js`**

Import `answer`; after the `/recall` block add a `POST /answer` handler with the same auth/error shape as `/recall`:

```js
// POST /answer — agentic RAG answer
if (url.pathname === '/answer' && req.method === 'POST') {
  if (!authorized(req)) { /* same 401 shape as /recall */ }
  const body = await readBody(req);
  if (typeof body.question !== 'string' || body.question.trim() === '') {
    // 400 { error: 'question is required' }
  }
  const result = await answer(store, body.question, body.limit ? { limit: body.limit } : {});
  // 200 JSON result; on throw: 500 { error: err.message }
}
```

(Match the exact 401/400/500 response code already used by `/recall` and `/remember` — do not invent a new shape.)

- [ ] **Step 4: Verify**

Run: `cd C:/Cursor_Project/memoria/packages/memoria-mcp && node --check src/create-server.js && node --check src/http.js && npm test`
Expected: syntax checks pass, full suite PASS.

- [ ] **Step 5: Commit**

```bash
cd C:/Cursor_Project/memoria
git add packages/memoria-mcp/src/create-server.js packages/memoria-mcp/src/http.js
git commit -m "feat(mcp): expose agentic answer as memoria_answer tool and POST /answer

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- packages/memoria-mcp/src/create-server.js packages/memoria-mcp/src/http.js
```

---

### Task 4: Deploy on 192.168.1.191 (MOP-gated)

**Files:**
- Modify: `docker-compose.yml` (repo root)

- [ ] **Step 1: MOP recall first**

Run `memoria_recall` with query `Memoria docker redeploy 8765 MOP`. If any memory starts `[MOP] mop_id=`, list its steps and follow them in order. This is a service rebuild, not a gNB/network action — the network safety gate does not apply.

- [ ] **Step 2: Add env vars to `docker-compose.yml`**

In the `memoria` service `environment:` block, after `MEMORIA_DB_PATH`:

```yaml
    # Agentic /answer LLM (LAN Strata, OpenAI-compatible). Values, not secrets.
    MEMORIA_LLM_BASE_URL: http://192.168.1.97:8081/v1
    MEMORIA_LLM_MODEL: qwen4-35b-a3b-iq4
    # MEMORIA_LLM_API_KEY: <set only if the endpoint ever requires auth>
```

The API key line stays commented — no key exists today; an empty env var would be a no-op anyway.

- [ ] **Step 3: Rebuild**

Run: `cd C:/Cursor_Project/memoria && docker compose up -d --build`
Expected: container `memoria_service` recreated and healthy.

- [ ] **Step 4: Health check**

Run: `curl -s http://192.168.1.191:8765/health`
Expected: 200 JSON, `memories` > 0.

- [ ] **Step 5: Smoke test**

Run: `curl -s -X POST http://192.168.1.191:8765/answer -H "Content-Type: application/json" -d "{\"question\":\"What is Memoria?\"}"`
Expected: 200 JSON with non-null `answer`, `citations` containing real vault ids, `rounds` ≥ 1, `llm.model` = `qwen4-35b-a3b-iq4`. If `no_results: true` comes back, pick a vault-backed question and retry once.

- [ ] **Step 6: Commit**

```bash
cd C:/Cursor_Project/memoria
git add docker-compose.yml
git commit -m "feat(deploy): Strata LLM env vars for agentic /answer

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- docker-compose.yml
```

---

## After all tasks (ship steps, not implementation)

1. Launch the **ship-verifier** subagent (mandatory per CLAUDE.md) against the live service — runtime proof of `POST /answer` + `memoria_answer`, evidence under `verification/`.
2. On a PASS verdict: move Network Equipment card `d1342780-4196-43d3-a2a5-00493dc703cb` to **Done** with a summary; confirm the board change to the user; store a durable milestone fact in Memoria with `[[Memoria]]` / `[[Strata]]` wikilinks.
3. A FAIL verdict means fix and re-verify — the card does NOT move to Done.