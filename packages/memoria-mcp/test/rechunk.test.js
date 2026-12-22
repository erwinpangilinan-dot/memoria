import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

process.env.MEMORIA_EMBEDDINGS = 'off';

const { planRechunk, applyRechunk } = await import('../src/rechunk.js');

// Mirrors the production schema (store.js cannot be imported on hosts where
// the embedding native deps do not load; rechunk.js is self-contained).
const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK(type IN ('episodic', 'semantic')),
  content TEXT NOT NULL,
  importance TEXT NOT NULL DEFAULT 'medium',
  vault_path TEXT,
  created_at TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  content, content='memories', content_rowid='rowid', tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_entities (
  memory_id TEXT NOT NULL, entity_id TEXT NOT NULL,
  PRIMARY KEY (memory_id, entity_id),
  FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE,
  FOREIGN KEY (entity_id) REFERENCES entities(id) ON DELETE CASCADE
);
`;

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'memoria-rechunk-'));
  const vault = join(dir, 'vault');
  mkdirSync(join(vault, '.memoria'), { recursive: true });
  const dbFile = join(vault, '.memoria', 'index.db');
  const db = new DatabaseSync(dbFile);
  db.exec(SCHEMA);
  return { dir, vault, db };
}

function addMemory(db, vault, { type = 'semantic', content, importance = 'high', entities = [] }) {
  const id = randomUUID();
  const created = '2026-08-02T01:11:22.769Z';
  const rel = `Facts/test-${id.slice(0, 8)}.md`;
  const body = `---\nid: ${id}\ntype: ${type}\nimportance: ${importance}\ncreated_at: ${created}\n---\n\n${content}\n`;
  mkdirSync(join(vault, 'Facts'), { recursive: true });
  writeFileSync(join(vault, rel), body, 'utf8');
  db.prepare(
    'INSERT INTO memories (id, type, content, importance, vault_path, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, type, content, importance, rel, created);
  for (const name of entities) {
    let row = db.prepare('SELECT id FROM entities WHERE name = ?').get(name);
    if (!row) {
      const entityId = randomUUID();
      db.prepare('INSERT INTO entities (id, name, created_at) VALUES (?, ?, ?)').run(entityId, name, created);
      row = { id: entityId };
    }
    db.prepare('INSERT OR IGNORE INTO memory_entities (memory_id, entity_id) VALUES (?, ?)').run(id, row.id);
  }
  return { id, rel, created };
}

const MOP =
  '[MOP] mop_id=demo | title=Demo | section=8/15 | Preparation\n' +
  'Triggers: demo\n' +
  'Entities: [[Network Equipment]]';

function oversizedContent() {
  return (
    MOP +
    '\n\n### One\n\n' +
    'lorem '.repeat(80) +
    'alpha-token.\n\n### Two\n\n' +
    'ipsum '.repeat(80) +
    'beta-token.\n\n### Three\n\n' +
    'dolor '.repeat(80) +
    'gamma-token.'
  );
}

test('small semantic memories are not planned', () => {
  const { dir, vault, db } = makeFixture();
  try {
    addMemory(db, vault, { content: 'A small fact with [[Network Equipment]] in it.' });
    const plan = planRechunk({ db, vaultPath: vault, maxChars: 1500 });
    assert.equal(plan.length, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('oversized episodic memories are skipped (daily-note links stay valid)', () => {
  const { dir, vault, db } = makeFixture();
  try {
    addMemory(db, vault, { type: 'episodic', content: oversizedContent() });
    const plan = planRechunk({ db, vaultPath: vault, maxChars: 1500 });
    assert.equal(plan.length, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('oversized semantic memory is planned into heading-aligned chunks', () => {
  const { dir, vault, db } = makeFixture();
  try {
    addMemory(db, vault, { content: oversizedContent(), entities: ['network equipment'] });
    const plan = planRechunk({ db, vaultPath: vault, maxChars: 1500 });
    assert.equal(plan.length, 1);
    const entry = plan[0];
    assert.ok(entry.chunks.length >= 3, `expected >=3 chunks, got ${entry.chunks.length}`);
    assert.deepEqual(entry.entities, ['network equipment']);
    for (const chunk of entry.chunks) {
      assert.ok(chunk.startsWith('[MOP]'), 'chunk lost the MOP header');
      assert.match(chunk, /\(\d+\/\d+\)/, 'chunk lost the part marker');
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dry-run apply changes nothing', async () => {
  const { dir, vault, db } = makeFixture();
  try {
    const { id, rel } = addMemory(db, vault, { content: oversizedContent() });
    const plan = planRechunk({ db, vaultPath: vault, maxChars: 1500 });
    const summary = await applyRechunk({ db, vaultPath: vault, plan, dryRun: true });
    assert.equal(summary.created, 0);
    assert.equal(summary.deleted, 0);
    assert.ok(db.prepare('SELECT 1 FROM memories WHERE id = ?').get(id), 'original row vanished');
    assert.ok(existsSync(join(vault, rel)), 'original file vanished');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apply replaces the memory with embedded-ready chunks, preserving metadata', async () => {
  const { dir, vault, db } = makeFixture();
  try {
    const { id, rel, created } = addMemory(db, vault, {
      content: oversizedContent(),
      importance: 'high',
      entities: ['network equipment'],
    });
    const plan = planRechunk({ db, vaultPath: vault, maxChars: 1500 });
    const embedded = [];
    const summary = await applyRechunk({
      db,
      vaultPath: vault,
      plan,
      embedOne: async (newId, content) => {
        embedded.push({ newId, len: content.length });
      },
    });
    assert.equal(summary.planned, 1);
    assert.equal(summary.created, plan[0].chunks.length);
    assert.equal(summary.deleted, 1);
    assert.equal(embedded.length, summary.created);

    // Old row and file are gone; new rows exist with preserved metadata.
    assert.ok(!db.prepare('SELECT 1 FROM memories WHERE id = ?').get(id), 'old row survived');
    assert.ok(!existsSync(join(vault, rel)), 'old file survived');
    const rows = db
      .prepare(
        `SELECT m.id, m.type, m.importance, m.created_at, m.vault_path, m.content
           FROM memories m ORDER BY m.created_at`
      )
      .all();
    assert.equal(rows.length, summary.created);
    for (const row of rows) {
      assert.equal(row.type, 'semantic');
      assert.equal(row.importance, 'high');
      assert.equal(row.created_at, created);
      assert.ok(existsSync(join(vault, row.vault_path)), `missing vault file ${row.vault_path}`);
    }

    // Entities re-linked to the new rows.
    const linked = db
      .prepare(
        `SELECT COUNT(*) n FROM memory_entities me JOIN entities e ON e.id = me.entity_id
          WHERE e.name = 'network equipment' AND me.memory_id IN (${rows.map(() => '?').join(',')})`
      )
      .get(...rows.map((r) => r.id));
    assert.equal(linked.n, rows.length);

    // FTS sees the new chunk content, not the old whole.
    const fts = db
      .prepare("SELECT COUNT(*) n FROM memories_fts WHERE memories_fts MATCH '\"alpha-token\"'")
      .get();
    assert.equal(fts.n, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failing embedOne does not abort the apply (reindex can backfill)', async () => {
  const { dir, vault, db } = makeFixture();
  try {
    addMemory(db, vault, { content: oversizedContent() });
    const plan = planRechunk({ db, vaultPath: vault, maxChars: 1500 });
    const summary = await applyRechunk({
      db,
      vaultPath: vault,
      plan,
      embedOne: async () => {
        throw new Error('model unavailable');
      },
    });
    assert.equal(summary.created, plan[0].chunks.length);
    assert.equal(summary.embed_failed, summary.created);
    const rows = db.prepare('SELECT COUNT(*) n FROM memories').get();
    assert.equal(rows.n, summary.created);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('re-planning after apply is a no-op (idempotent)', async () => {
  const { dir, vault, db } = makeFixture();
  try {
    addMemory(db, vault, { content: oversizedContent() });
    const plan = planRechunk({ db, vaultPath: vault, maxChars: 1500 });
    await applyRechunk({ db, vaultPath: vault, plan });
    const again = planRechunk({ db, vaultPath: vault, maxChars: 1500 });
    assert.equal(again.length, 0, 'chunks were re-planned for splitting');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});