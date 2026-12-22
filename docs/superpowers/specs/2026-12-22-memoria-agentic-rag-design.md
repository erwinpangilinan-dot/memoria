# Memoria Agentic RAG — `/answer` (design)

Date: 2026-12-22 · Board: Network Equipment, card `d1342780-4196-43d3-a2a5-00493dc703cb`

## Intent

Make Memoria answer questions end-to-end: instead of returning ranked rows for the
agent to re-read, `/answer` plans, iterates retrieval, and returns a synthesized
answer with citations to real memories.

## Goals

- One chat call to plan (question → 1–4 sub-queries), a retrieval loop (max 3
  rounds), one chat call to compose a cited answer.
- Exposed as MCP tool `memoria_answer` and HTTP endpoint `POST /answer`, both
  behind the existing bearer token.
- Answer JSON: `{ question, answer, citations: [{ id, vault_path, score, excerpt }],
  rounds, queries, llm: { base_url, model } }`. Citations map 1:1 to `[n]` markers
  in the answer text.
- Env-driven LLM config, zero new dependencies (stdlib `fetch`).

## Non-goals

- No changes to `store.recall`/`store.entity` scoring.
- No streaming, no conversation memory, no answer caching.
- No fallback answer when the LLM is down — honest error naming the endpoint.

## Approaches considered

1. **Env-configured OpenAI-compatible chat client over the LAN Strata endpoint**
   (chosen). Free, local, matches the local-first design; Dashboard already uses
   this endpoint (`OLLAMA_BASE_URL`). Trade-off: small, slow model.
2. Anthropic API — better answers, but key management + cost in a local service.
3. Embeddings-only "extractive" answer (no chat model) — not agentic; rejected.

## Design (the how, as decided)

- **Config** (`src/config.js`): `llmBaseUrl()` default
  `http://192.168.1.97:8081/v1`, `llmModel()` default `qwen4-35b-a3b-iq4`,
  `llmApiKey()` from `MEMORIA_LLM_API_KEY` (optional; sent only when set).
- **New `src/answer.js`**: `answer(store, question, options)`.
  - `chat()` helper: `POST {base}/chat/completions`, JSON mode-ish (strict
    JSON requested in prompt), timeout via `AbortSignal`, errors name the
    endpoint and fix path.
  - **Plan**: returns `{ queries: string[] }`; on parse failure, treat the whole
    question as one query.
  - **Loop** (≤3 rounds): `store.recall(q, 8)` per query; any `[[Entity]]`-looking
    tokens in top hits expand via `store.entity()`; candidates deduped by id,
    best score kept; stop early when a round adds nothing new.
  - **Compose**: prompt lists numbered memories (id, vault_path, excerpt); answer
    must use `[n]` citations; server validates markers resolve, drops unknowns.
  - Empty retrieval → `{ answer: null, no_results: true, ... }` (no LLM compose
    on empty set).
- **Wiring**: `create-server.js` registers `memoria_answer` (zod: question,
  limit?) delegating to `answer()`; `http.js` adds `POST /answer`
  (`{ question }` body) with the same auth + error shape as `/recall`.
- **Deploy**: `docker-compose.yml` gets the three env vars (values, not secrets).
- **Tests** (`test/answer.test.js`): stub chat fn; assert loop terminates,
  dedupes, citations resolve to real ids/vault paths, empty-retrieval path,
  LLM-down error names the endpoint.

## Left to the builder

Exact prompt wording, excerpt length, whether `limit` applies per-query or total.