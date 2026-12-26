import { llmBaseUrl, llmModel, llmApiKey } from './config.js';
import { extractEntities } from './entities.js';

const EXCERPT = 400;
const LLM_TIMEOUT_MS = 180_000;
const RECALL_LIMIT = 8;
const MAX_ROUNDS = 3;
const MAX_ENTITY_LOOKUPS = 3;
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20; // mirrors the MCP tool schema's zod bounds (create-server.js)

const scoreOf = (row) => (typeof row.score === 'number' ? row.score : -1);

/** Coerce an untrusted limit: garbage/negative -> default; clamp to 1..MAX_LIMIT. */
const limitOf = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.floor(n));
};

function excerpt(content) {
  return String(content ?? '').slice(0, EXCERPT);
}

function mergeRow(seen, row) {
  const existing = seen.get(row.id);
  if (!existing || scoreOf(row) > scoreOf(existing)) seen.set(row.id, row);
}

const PLAN_SYSTEM =
  'You split a user question into focused retrieval queries for a memory search. Reply with strict JSON only — no prose.';

const COMPOSE_SYSTEM =
  'You answer questions strictly from the provided memories. Every claim must carry a [n] citation marker matching a memory number. Never invent sources or add outside knowledge.';

/**
 * One OpenAI-compatible chat completion. Every failure throws an honest error
 * naming the endpoint and the fix path — never a bare "fetch failed".
 */
export async function chatCompletion(messages, opts = {}) {
  const base = opts.base_url ?? llmBaseUrl();
  const model = opts.model ?? llmModel();
  const apiKey = opts.api_key ?? llmApiKey();
  const timeoutMs = opts.timeout_ms ?? LLM_TIMEOUT_MS;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `${base}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  // Network-level failure: the endpoint itself could not be reached.
  const unreachable = (cause) =>
    new Error(
      `Memoria LLM endpoint unreachable at ${url} (check Strata is running, or set MEMORIA_LLM_BASE_URL / MEMORIA_LLM_MODEL)`,
      { cause },
    );
  // The endpoint answered but rejected the request: name the status and the fix path.
  const rejected = (res) => {
    const hint =
      res.status === 401 || res.status === 403
        ? 'set MEMORIA_LLM_API_KEY'
        : res.status === 404
          ? 'check MEMORIA_LLM_MODEL'
          : 'check MEMORIA_LLM_BASE_URL / MEMORIA_LLM_MODEL';
    return new Error(
      `Memoria LLM at ${url} responded HTTP ${res.status} — the endpoint is up but rejected the request (${hint})`,
    );
  };

  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, messages, temperature: 0.2 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw unreachable(err);
  }
  if (!res.ok) throw rejected(res);
  try {
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('no completion text in response');
    return content;
  } catch (err) {
    throw new Error(
      `Memoria LLM at ${url} returned an unusable response (${err.message})`,
      { cause: err },
    );
  }
}

/** Plan step: 1–4 sub-queries as strict JSON; any bad shape falls back to [question]. */
async function planQueries(question, chat) {
  const text = await chat([
    { role: 'system', content: PLAN_SYSTEM },
    {
      role: 'user',
      content:
        `Question: ${question}\n\n` +
        'Return strict JSON of the form {"queries": ["...", "..."]} with 1 to 4 sub-queries, at most 12 words each.',
    },
  ]);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [question];
  }
  if (!Array.isArray(parsed?.queries)) return [question];
  const queries = parsed.queries
    .filter((s) => typeof s === 'string')
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .slice(0, 4);
  return queries.length > 0 ? queries : [question];
}

/**
 * Retrieval loop: round 1 recalls every planned query; later rounds only expand
 * entities (top-5 rows by score, at most 3 unseen lookups per round). Stops
 * early when a round adds zero new ids. Returns rows and rounds executed.
 */
async function retrieve(store, queries, maxRounds) {
  const seen = new Map();
  const triedEntities = new Set();
  let rounds = 0;

  for (const q of queries) {
    const rows = await store.recall(q, RECALL_LIMIT);
    for (const row of rows) mergeRow(seen, row);
  }
  rounds = 1;

  while (rounds < maxRounds) {
    const top = [...seen.values()].sort((a, b) => scoreOf(b) - scoreOf(a)).slice(0, 5);
    const names = [];
    for (const row of top) {
      for (const name of extractEntities(row.content)) {
        if (!triedEntities.has(name)) {
          triedEntities.add(name);
          names.push(name);
          if (names.length >= MAX_ENTITY_LOOKUPS) break;
        }
      }
      if (names.length >= MAX_ENTITY_LOOKUPS) break;
    }
    if (names.length === 0) break;

    const before = seen.size;
    for (const name of names) {
      const result = await store.entity(name);
      const rows = Array.isArray(result) ? result : result?.memories ?? [];
      for (const row of rows) mergeRow(seen, row);
    }
    rounds++;
    if (seen.size === before) break; // round added zero new ids — stop early
  }

  return { rows: [...seen.values()], rounds };
}

/** Compose step: numbered memories, answer must cite with [n] markers. */
async function composeFrom(question, ranked, chat) {
  const lines = ranked
    .map((row, i) => `[${i + 1}] id=${row.id} vault_path=${row.vault_path}\n${excerpt(row.content)}`)
    .join('\n\n');
  return chat([
    { role: 'system', content: COMPOSE_SYSTEM },
    {
      role: 'user',
      content: `Question: ${question}\n\nMemories:\n\n${lines}\n\nWrite the answer now, citing with [n] markers.`,
    },
  ]);
}

/** Keep only markers 1..candidates.length; citations ordered by first appearance. */
function validateCitations(text, candidates) {
  const used = new Map();
  for (const m of text.matchAll(/\[(\d+)\]/g)) {
    const n = Number(m[1]);
    if (n >= 1 && n <= candidates.length && !used.has(n)) used.set(n, candidates[n - 1]);
  }
  return [...used.values()].map((row) => ({
    id: row.id,
    vault_path: row.vault_path,
    score: row.score,
    excerpt: excerpt(row.content),
  }));
}

/**
 * Agentic answer: plan sub-queries, loop retrieval, compose a cited answer.
 * Empty retrieval short-circuits to { answer: null, no_results: true } without
 * a compose call. Throws Error('question is required') on empty input.
 */
export async function answer(store, question, options = {}) {
  const trimmed = String(question ?? '').trim();
  if (trimmed === '') throw new Error('question is required');
  const limit = limitOf(options.limit);
  const maxRounds = options.maxRounds ?? MAX_ROUNDS;
  const chat = options.chat ?? chatCompletion;

  const queries = await planQueries(trimmed, chat);
  const { rows, rounds } = await retrieve(store, queries, maxRounds);
  const ranked = [...rows].sort((a, b) => scoreOf(b) - scoreOf(a)).slice(0, limit);

  let answerText = null;
  let citations = [];
  if (ranked.length > 0) {
    answerText = await composeFrom(trimmed, ranked, chat);
    citations = validateCitations(answerText, ranked);
  }

  return {
    question: trimmed,
    answer: answerText,
    // candidates[n - 1] is the source memory behind the answer's [n] citation
    // marker: the numbered memories passed to compose, in rank order, cited
    // or not. Lets a client resolve [n] without re-running retrieval.
    candidates: ranked.map((row) => ({ id: row.id, vault_path: row.vault_path })),
    citations,
    rounds,
    queries,
    no_results: answerText === null,
    llm: { base_url: llmBaseUrl(), model: llmModel() },
  };
}