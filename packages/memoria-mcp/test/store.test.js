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