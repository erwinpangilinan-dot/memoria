import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Deterministic mock vectors (no model download). Caveat: mock embeddings are
// character-hash based, so they over-state similarity for template-shared text
// and carry a high baseline for unrelated English (~0.80 cosine). The pairs
// below are chosen for robust margins in that space; production defaults to
// 0.92 for real all-MiniLM-L6-v2 vectors (see config.nearDupSim).
process.env.MEMORIA_EMBEDDINGS = 'mock';

const { MemoryStore } = await import('../src/store.js');
const { distanceToCosine } = await import('../src/vectors.js');
const { nearDupSim } = await import('../src/config.js');

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'memoria-store-'));
  const store = new MemoryStore(join(dir, 'vault', '.memoria', 'index.db'), join(dir, 'vault'));
  return { dir, store };
}

test('distanceToCosine maps sqlite-vec L2 distance to cosine for unit vectors', () => {
  assert.equal(distanceToCosine(0), 1); // identical vectors -> cosine 1
  assert.ok(Math.abs(distanceToCosine(Math.SQRT2)) < 1e-9); // orthogonal -> 0
  assert.equal(distanceToCosine(2), 0); // beyond the unit circle -> clamped to 0
});

test('relevance gate requires lexical grounding on both retrieval paths', () => {
  const { dir, store } = makeStore();
  try {
    const distFor = (s) => Math.sqrt(2 * (1 - s)); // cosine -> sqlite-vec L2 distance

    const tokens4 = ['alpha', 'beta', 'gamma', 'delta'];
    const base = {
      id: 'gate-test',
      importance: 'medium',
      created_at: new Date().toISOString(),
    };

    // 1. Keyword hit on incidental words only (the "python list comprehension"
    //    leak: bm25 top-1, coverage 0.5, vector sim 0.31) — must be rejected.
    const incidental = store.scoreRow(
      { ...base, fts_raw: -1, vector_distance: distFor(0.31), like_match: false, content: 'alpha beta' },
      tokens4, 1
    );
    assert.equal(incidental.relevant, false);

    // 2. Semantic-only hit on an adjacent topic (the "kubernetes cluster
    //    autoscaling" leak: vector sim 0.56, coverage 0.25) — must be rejected.
    const semanticOnly = store.scoreRow(
      { ...base, fts_raw: null, vector_distance: distFor(0.56), like_match: false, content: 'alpha' },
      tokens4, 1
    );
    assert.equal(semanticOnly.relevant, false);

    // 3. True match: strong vector AND real lexical grounding — kept.
    const kept = store.scoreRow(
      { ...base, fts_raw: null, vector_distance: distFor(0.56), like_match: false, content: 'alpha beta gamma' },
      tokens4, 1
    );
    assert.equal(kept.relevant, true);

    // 4. Lexical match with no vector in the pool: bm25 hit at exactly the
    //    0.6 coverage floor — kept (floor is inclusive).
    const tokens5 = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
    const lexical = store.scoreRow(
      { ...base, fts_raw: -0.5, vector_distance: null, like_match: false, content: 'alpha beta gamma' },
      tokens5, 1
    );
    assert.equal(lexical.relevant, true);

    // 5. LIKE fallback stays unconditional (pool-empty path).
    const like = store.scoreRow(
      { ...base, fts_raw: null, vector_distance: null, like_match: true, content: 'zzz' },
      tokens4, 1
    );
    assert.equal(like.relevant, true);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nearDupSim defaults to 0.92 and falls back on invalid overrides', () => {
  const saved = process.env.MEMORIA_NEAR_DUP_SIM;
  try {
    delete process.env.MEMORIA_NEAR_DUP_SIM;
    assert.equal(nearDupSim(), 0.92);
    process.env.MEMORIA_NEAR_DUP_SIM = '0.8';
    assert.equal(nearDupSim(), 0.8);
    process.env.MEMORIA_NEAR_DUP_SIM = 'banana';
    assert.equal(nearDupSim(), 0.92, 'non-numeric falls back to the default');
    process.env.MEMORIA_NEAR_DUP_SIM = '1.5';
    assert.equal(nearDupSim(), 0.92, 'out-of-range falls back to the default');
  } finally {
    if (saved === undefined) delete process.env.MEMORIA_NEAR_DUP_SIM;
    else process.env.MEMORIA_NEAR_DUP_SIM = saved;
  }
});

test('re-storing near-identical telemetry rolls up instead of inserting', async () => {
  const { dir, store } = makeStore();
  try {
    const first = await store.remember(
      '[[OPNsense]] config change detected: router config last modified 2026-12-07.',
      'semantic',
      'medium'
    );
    assert.equal(first.stored, true, 'the first notification stores');

    const second = await store.remember(
      '[[OPNsense]] config change detected: router config last modified 2026-12-15.',
      'semantic',
      'medium'
    );
    assert.equal(second.stored, false, 'a near-identical notification must not add a memory');
    assert.equal(second.duplicate, true);
    assert.equal(second.near_duplicate, true, 'labeled a near-duplicate, not an exact one');
    assert.ok(second.similarity >= nearDupSim(), 'reported similarity meets the threshold');
    assert.equal(store.status().total_memories, 1, 'the vault did not grow');
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('genuinely distinct facts are not over-merged', async () => {
  const { dir, store } = makeStore();
  try {
    const a = await store.remember(
      'The staging database was migrated to PostgreSQL 16 last Tuesday.',
      'semantic',
      'medium'
    );
    const b = await store.remember(
      'The backup schedule changed to nightly at 2am UTC.',
      'semantic',
      'medium'
    );
    assert.equal(a.stored, true);
    assert.equal(b.stored, true, 'a distinct fact must still store');
    assert.equal(b.near_duplicate, undefined, 'not flagged as a near-duplicate');
    assert.equal(store.status().total_memories, 2);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exact-content duplicates are still caught (existing behavior preserved)', async () => {
  const { dir, store } = makeStore();
  try {
    const content = 'The quarterly budget review is scheduled for the first Monday.';
    const first = await store.remember(content, 'semantic', 'medium');
    assert.equal(first.stored, true);
    const second = await store.remember(content, 'semantic', 'medium');
    assert.equal(second.stored, false);
    assert.equal(second.duplicate, true);
    assert.equal(second.near_duplicate, undefined, 'an exact dup is not labeled near_duplicate');
    assert.equal(store.status().total_memories, 1);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Strata qwen3 migration: embed_meta schema tracking + HTTP embedding ---

function envTxn(overrides) {
  const saved = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

test('embed_meta survives a matching-config reopen (vectors are not wiped)', async () => {
  const restore = envTxn({ MEMORIA_EMBED_DIM: '8' }); // file-level mock mode stays on
  const dir = mkdtempSync(join(tmpdir(), 'memoria-meta-'));
  const dbPath = join(dir, 'vault', '.memoria', 'index.db');
  const vault = join(dir, 'vault');
  try {
    const first = new MemoryStore(dbPath, vault);
    const saved = await first.remember(
      'The Strata embeddings service serves 1024-dim qwen3 vectors.',
      'semantic',
      'high'
    );
    assert.equal(saved.stored, true);
    assert.equal(first.status().embeddings.indexed, 1);
    const meta = first.db.prepare('SELECT embed_model, embed_dim FROM embed_meta').get();
    assert.equal(meta.embed_dim, 8, 'first boot records the schema it built');
    first.db.close();

    const second = new MemoryStore(dbPath, vault); // same model+dim -> meta matches
    assert.equal(second.status().embeddings.indexed, 1, 'a matching config must not wipe vectors');
    assert.equal(second.status().embeddings.error, null);
    second.db.close();
  } finally {
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a dim or model change auto-recreates memory_embeddings at the new schema', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memoria-meta-'));
  const dbPath = join(dir, 'vault', '.memoria', 'index.db');
  const vault = join(dir, 'vault');
  const savedDim = process.env.MEMORIA_EMBED_DIM;
  const savedModel = process.env.MEMORIA_EMBED_MODEL;
  try {
    process.env.MEMORIA_EMBED_DIM = '8';
    const first = new MemoryStore(dbPath, vault);
    await first.remember('Nightly backups run at 2am UTC on the staging cluster.', 'semantic', 'high');
    assert.equal(first.status().embeddings.indexed, 1);
    first.db.close();

    // Dim changed: the stale 8-dim vectors cannot live in a 16-dim table.
    process.env.MEMORIA_EMBED_DIM = '16';
    const second = new MemoryStore(dbPath, vault);
    assert.equal(second.status().embeddings.indexed, 0, 'stale vectors are dropped, not misread');
    assert.equal(second.status().embeddings.dim, 16);
    const meta = second.db.prepare('SELECT embed_model, embed_dim FROM embed_meta').get();
    assert.equal(meta.embed_dim, 16, 'embed_meta tracks the live schema');
    second.db.close();

    // Model changed (same dim): also stale -> meta updated to the new model.
    process.env.MEMORIA_EMBED_MODEL = 'test-model-b';
    const third = new MemoryStore(dbPath, vault);
    const metaAfter = third.db.prepare('SELECT embed_model, embed_dim FROM embed_meta').get();
    assert.equal(metaAfter.embed_model, 'test-model-b');
    assert.equal(metaAfter.embed_dim, 16);
    third.db.close();
  } finally {
    if (savedDim === undefined) delete process.env.MEMORIA_EMBED_DIM;
    else process.env.MEMORIA_EMBED_DIM = savedDim;
    if (savedModel === undefined) delete process.env.MEMORIA_EMBED_MODEL;
    else process.env.MEMORIA_EMBED_MODEL = savedModel;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('status exposes the embedding endpoint, model and dim', () => {
  const restore = envTxn({
    MEMORIA_EMBEDDINGS: undefined, // auto mode, as in production
    MEMORIA_EMBED_URL: 'http://embed.example/v1/embeddings',
    MEMORIA_EMBED_MODEL: 'qwen3-embedding-0.6b',
    MEMORIA_EMBED_DIM: '1024',
  });
  const dir = mkdtempSync(join(tmpdir(), 'memoria-status-'));
  try {
    const store = new MemoryStore(join(dir, 'vault', '.memoria', 'index.db'), join(dir, 'vault'));
    const { embeddings } = store.status();
    assert.equal(embeddings.url, 'http://embed.example/v1/embeddings');
    assert.equal(embeddings.model, 'qwen3-embedding-0.6b');
    assert.equal(embeddings.dim, 1024);
    assert.equal(embeddings.enabled, true);
    assert.equal(embeddings.error, null);
    store.db.close();
  } finally {
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('remember survives an unreachable embedding endpoint (honest embedding_error)', async () => {
  const restore = envTxn({
    MEMORIA_EMBEDDINGS: undefined, // auto mode: HTTP path, not the file-level mock
    MEMORIA_EMBED_URL: 'http://embed.example/v1/embeddings',
    MEMORIA_EMBED_MODEL: 'qwen3-embedding-0.6b',
  });
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('connect ECONNREFUSED');
  };
  const dir = mkdtempSync(join(tmpdir(), 'memoria-outage-'));
  try {
    const store = new MemoryStore(join(dir, 'vault', '.memoria', 'index.db'), join(dir, 'vault'));
    const result = await store.remember(
      'The backup schedule changed to nightly at 2am UTC.',
      'semantic',
      'high'
    );
    assert.equal(result.stored, true, 'an embedding outage must not brick storing');
    assert.ok(
      result.embedding_error.includes('http://embed.example/v1/embeddings'),
      'the error names the failing endpoint'
    );
    assert.equal(store.status().embeddings.indexed, 0, 'no vector was stored');
    assert.equal(store.status().total_memories, 1, 'the memory itself is safe');
    store.db.close();
  } finally {
    globalThis.fetch = savedFetch;
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recall embeds queries with the prefix while documents embed raw', async () => {
  const restore = envTxn({
    MEMORIA_EMBEDDINGS: undefined,
    MEMORIA_EMBED_URL: 'http://embed.example/v1/embeddings',
    MEMORIA_EMBED_MODEL: 'qwen3-embedding-0.6b',
    MEMORIA_EMBED_DIM: '2', // stub vectors are 2-dim; keep the table consistent
  });
  const savedFetch = globalThis.fetch;
  const inputs = [];
  globalThis.fetch = async (url, opts) => {
    inputs.push(JSON.parse(opts.body).input);
    return { ok: true, status: 200, json: async () => ({ data: [{ embedding: [1, 0] }] }), text: async () => '' };
  };
  const dir = mkdtempSync(join(tmpdir(), 'memoria-prefix-'));
  try {
    const store = new MemoryStore(join(dir, 'vault', '.memoria', 'index.db'), join(dir, 'vault'));
    await store.remember('Nightly backups run at 2am UTC.', 'semantic', 'high');
    await store.recall('backup schedule', 3);
    // remember() ran a best-effort dedupe query first, then embedded the document.
    assert.ok(inputs[0].startsWith('Instruct:'), 'the dedupe check embeds as a query');
    assert.equal(inputs[1], 'Nightly backups run at 2am UTC.', 'the stored document embeds raw');
    assert.ok(inputs[2].startsWith('Instruct:'), 'the recall query embeds as a query');
    store.db.close();
  } finally {
    globalThis.fetch = savedFetch;
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});