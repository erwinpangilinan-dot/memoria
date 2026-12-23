import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

process.env.MEMORIA_EMBEDDINGS = 'off';

// forget.js and consolidate.js are dependency-light (node builtins + vault/entities),
// so these run natively. store.js itself is not importable on hosts where the
// embedding native deps do not load; the store method is a thin delegation.
const { forgetMemories, deleteMemory } = await import('../src/forget.js');
const { consolidate } = await import('../src/consolidate.js');

// Mirrors the production schema (same fixture as rechunk.test.js).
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
  const dir = mkdtempSync(join(tmpdir(), 'memoria-forget-'));
  const vault = join(dir, 'vault');
  mkdirSync(join(vault, '.memoria'), { recursive: true });
  const db = new DatabaseSync(join(vault, '.memoria', 'index.db'));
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

test('dry-run previews matches and deletes nothing', () => {
  const { dir, vault, db } = makeFixture();
  try {
    const { id, rel } = addMemory(db, vault, {
      content: 'Stale fact about zebra-token deployments.',
      entities: ['Zebra Co'],
    });
    const result = forgetMemories(db, vault, [id], { dryRun: true });
    assert.equal(result.dry_run, true);
    assert.equal(result.would_delete.length, 1);
    assert.equal(result.would_delete[0].id, id);
    assert.match(result.would_delete[0].content_preview, /zebra-token/);
    assert.deepEqual(result.missing, []);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_entities').get().n, 1);
    assert.ok(existsSync(join(vault, rel)));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apply deletes row, entity links, vault file, and the FTS match', () => {
  const { dir, vault, db } = makeFixture();
  try {
    const { id, rel } = addMemory(db, vault, {
      content: 'Obsolete wombat-token record.',
      entities: ['Wombat Inc'],
    });
    const result = forgetMemories(db, vault, [id], { dryRun: false });
    assert.equal(result.dry_run, false);
    assert.equal(result.deleted, 1);
    assert.equal(result.results[0].status, 'deleted');
    assert.equal(result.results[0].file_removed, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_entities').get().n, 0);
    assert.ok(!existsSync(join(vault, rel)));
    const ftsHits = db
      .prepare(`SELECT COUNT(*) AS n FROM memories_fts WHERE memories_fts MATCH '"wombat-token"'`)
      .get().n;
    assert.equal(ftsHits, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing ids are reported and the rest of the batch still deletes', () => {
  const { dir, vault, db } = makeFixture();
  try {
    const a = addMemory(db, vault, { content: 'Real fact about quokka-token.' });
    const b = addMemory(db, vault, { content: 'Another real fact.' });
    const result = forgetMemories(db, vault, [a.id, randomUUID(), b.id], { dryRun: false });
    assert.equal(result.deleted, 2);
    assert.equal(result.results[0].status, 'deleted');
    assert.equal(result.results[1].status, 'not_found');
    assert.equal(result.results[2].status, 'deleted');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deleteMemory on an unknown id is a no-op', () => {
  const { dir, vault, db } = makeFixture();
  try {
    const result = deleteMemory(db, vault, randomUUID());
    assert.equal(result.status, 'not_found');
    assert.equal('file_removed' in result, false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('consolidate dedupe deletes the vault file too (reindex cannot resurrect it)', () => {
  const { dir, vault, db } = makeFixture();
  try {
    const content = 'duplicate token content shared by two rows';
    const a = addMemory(db, vault, { content });
    const b = addMemory(db, vault, { content });
    const store = { db, vaultPath: vault };
    const result = consolidate(store, { dry_run: false });
    const act = result.actions.find((entry) => entry.action === 'dedupe');
    assert.ok(act, 'dedupe action expected');
    assert.equal(result.applied, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 1);
    const keptRel = act.keep === a.id ? a.rel : b.rel;
    const removedRel = act.keep === a.id ? b.rel : a.rel;
    assert.ok(existsSync(join(vault, keptRel)), 'kept memory file must remain');
    assert.ok(!existsSync(join(vault, removedRel)), 'deduped memory file must be deleted');
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM memories WHERE id = ?').get(act.keep).n,
      1,
      'kept row must remain'
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('consolidate promote moves the file: the episodic original is not left behind', () => {
  const { dir, vault, db } = makeFixture();
  try {
    const id = randomUUID();
    const created = '2026-08-02T01:11:22.769Z';
    const content = 'Aged episode: the zebra-token rollout finished cleanly on staging.';
    const oldRel = `Episodes/2026-08-02-aged-episode-${id.slice(0, 8)}.md`;
    mkdirSync(join(vault, 'Episodes'), { recursive: true });
    writeFileSync(
      join(vault, oldRel),
      `---\nid: ${id}\ntype: episodic\nimportance: medium\ncreated_at: ${created}\n---\n\n${content}\n`,
      'utf8'
    );
    db.prepare(
      'INSERT INTO memories (id, type, content, importance, vault_path, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(id, 'episodic', content, 'medium', oldRel, created);

    const store = { db, vaultPath: vault };
    const dry = consolidate(store, { dry_run: true });
    assert.ok(
      dry.actions.some((a) => a.action === 'promote' && a.memory_id === id),
      'aged episodic memory must be flagged for promotion'
    );

    const result = consolidate(store, { dry_run: false });
    assert.equal(result.applied, 1);

    const row = db.prepare('SELECT type, vault_path FROM memories WHERE id = ?').get(id);
    assert.equal(row.type, 'semantic', 'row is promoted in place');
    assert.ok(row.vault_path.startsWith('Facts/'), 'canonical semantic path');
    assert.ok(existsSync(join(vault, row.vault_path)), 'the semantic copy exists');
    assert.ok(!existsSync(join(vault, oldRel)), 'the episodic original must be deleted');

    // Exactly one file in the vault carries this id.
    const carriers = [];
    for (const dirName of ['Facts', 'Episodes']) {
      const abs = join(vault, dirName);
      if (!existsSync(abs)) continue;
      for (const name of readdirSync(abs)) {
        if (readFileSync(join(abs, name), 'utf8').includes(`id: ${id}`)) carriers.push(`${dirName}/${name}`);
      }
    }
    assert.deepEqual(carriers, [row.vault_path], 'exactly one file per id — no duplicate twin');

    // A second run must not promote it again.
    const again = consolidate(store, { dry_run: false });
    assert.equal(again.applied, 0, 'promotion is one-shot');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});