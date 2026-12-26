import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractEntitiesForDocument, normalizeEntity } from './entities.js';
import { embedText } from './embed.js';
import {
  embedDim,
  embedModel,
  embeddingsEnabled,
  embeddingsMode,
  embedUrl,
  nearDupSim,
} from './config.js';
import { evaluateSalience } from './gate.js';
import { appendDailyNote, ensureEntityPage, writeMemoryFile } from './vault.js';
import { buildGraph } from './graph.js';
import { consolidate } from './consolidate.js';
import { forgetMemories } from './forget.js';
import { reindexVault } from './reindex.js';
import {
  distanceToCosine,
  embeddingCount,
  ensureVectorSchema,
  initVectorExtension,
  searchEmbeddings,
  upsertEmbedding,
} from './vectors.js';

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
  content,
  content='memories',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content)
  VALUES ('delete', old.rowid, old.content);
END;

CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content)
  VALUES ('delete', old.rowid, old.content);
  INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_entities (
  memory_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  PRIMARY KEY (memory_id, entity_id),
  FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE,
  FOREIGN KEY (entity_id) REFERENCES entities(id) ON DELETE CASCADE
);
`;

const IMPORTANCE_WEIGHT = { high: 1, medium: 0.55, low: 0.25 };
const VERSION = '0.5.0';
// Vector hits below this cosine similarity are unrelated and never returned.
// Recalibrated 0.3 -> 0.4 for the qwen3-1024 HTTP embeddings: unrelated text
// in this vault clusters at ~0.30-0.35 (generic infra vocabulary pulls
// "kubernetes cluster autoscaling" to 0.56 against cluster-setup records),
// while every true golden-set match sits at >= 0.55.
const MIN_VECTOR_SIM = 0.4;
// A vector hit must also have lexical grounding: at least 30% of the query's
// meaningful words present. Semantic-only hits on adjacent topics are noise
// (golden-set negatives leak at coverage <= 0.25; true matches at >= 0.33).
const MIN_VECTOR_COVERAGE = 0.3;
const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'at', 'be', 'by', 'can', 'do', 'does', 'for', 'from', 'how',
  'i', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'the', 'to', 'what', 'which',
  'with', 'we', 'you', 'this', 'that', 'there', 'was', 'were', 'will', 'should', 'would',
]);

export class MemoryStore {
  constructor(dbFile, vault) {
    this.vaultPath = vault;
    this.vectorsReady = false;
    mkdirSync(dirname(dbFile), { recursive: true });
    this.db = new DatabaseSync(dbFile, { allowExtension: true });
    this.db.exec(SCHEMA);
    if (embeddingsEnabled()) {
      try {
        initVectorExtension(this.db);
        ensureVectorSchema(this.db);
        this.vectorsReady = true;
      } catch (err) {
        this.vectorError = err.message;
      }
    }
    this.backfillEntities();
  }

  backfillEntities() {
    const linked = this.db.prepare('SELECT COUNT(*) AS n FROM memory_entities').get().n;
    if (linked > 0) return;
    const rows = this.db.prepare('SELECT id, content, created_at FROM memories').all();
    for (const row of rows) {
      this.linkEntities(row.id, extractEntitiesForDocument(row.content), row.created_at);
    }
  }

  async remember(
    content,
    memoryType = 'semantic',
    importance = 'medium',
    force = false,
    { inferEntities = true } = {}
  ) {
    const trimmed = content.trim();
    const gate = evaluateSalience(trimmed, { importance, memoryType, force, inferEntities });
    if (!gate.store) {
      return {
        stored: false,
        reason: gate.reason,
        salience_score: gate.score,
        hint: 'Use force:true or importance:high to store anyway.',
      };
    }

    // Best-effort duplicate check. recall() embeds the query side too, so an
    // embedding outage makes this throw; storing must survive it — the failure
    // is reported honestly via embedding_error from the embed below.
    let dup = [];
    try {
      dup = await this.recall(trimmed.split(/\s+/).slice(0, 8).join(' '), 1, memoryType);
    } catch {
      dup = [];
    }
    if (dup.length && dup[0].content.trim() === trimmed) {
      return { stored: false, duplicate: true, existing: this.formatRow(dup[0]) };
    }

    // Embed once; the vector is reused for the near-duplicate check and indexing.
    // An unreachable embedding endpoint must not brick storing: the memory is
    // saved without a vector (reindex backfills it later) and the failure is
    // reported honestly on the result instead of being swallowed.
    let queryVector = null;
    let embedError = null;
    if (this.vectorsReady) {
      try {
        queryVector = await embedText(trimmed);
      } catch (err) {
        embedError = err.message;
      }
    }

    // Near-duplicate: a highly-similar memory already exists, so roll it up
    // instead of inserting a near-identical copy. This is what collapses repeated
    // auto-generated telemetry (same event, different timestamp/device/version)
    // that exact-content dedupe cannot catch.
    if (queryVector) {
      const best = searchEmbeddings(this.db, queryVector, 1, memoryType)[0];
      if (best && best.vector_distance != null) {
        const sim = distanceToCosine(best.vector_distance);
        if (sim >= nearDupSim()) {
          return {
            stored: false,
            duplicate: true,
            near_duplicate: true,
            similarity: Math.round(sim * 1000) / 1000,
            existing: this.formatRow(best),
          };
        }
      }
    }

    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const vaultRel = writeMemoryFile(
      this.vaultPath,
      memoryType,
      trimmed,
      importance,
      id,
      gate.entities
    );

    this.db
      .prepare(
        `INSERT INTO memories (id, type, content, importance, vault_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, memoryType, trimmed, importance, vaultRel, createdAt);

    this.linkEntities(id, gate.entities, createdAt);
    if (!embedError) await this.embedMemoryId(id, trimmed, queryVector);

    const daily_path =
      memoryType === 'episodic' ? appendDailyNote(this.vaultPath, memoryType, trimmed, vaultRel) : null;
    const entity_pages = gate.entities.map((name) =>
      ensureEntityPage(this.vaultPath, name, vaultRel)
    );

    return {
      stored: true,
      id,
      type: memoryType,
      importance,
      salience_score: gate.score,
      entities: gate.entities,
      vault_path: vaultRel,
      daily_path,
      entity_pages,
      created_at: createdAt,
      ...(embedError ? { embedding_error: embedError } : {}),
    };
  }

  async embedMemoryId(id, content = null, precomputedVector = null) {
    if (!this.vectorsReady) return;
    const row = this.db.prepare('SELECT rowid, content FROM memories WHERE id = ?').get(id);
    if (!row) return;
    const vector = precomputedVector ?? (await embedText(content ?? row.content));
    if (vector) upsertEmbedding(this.db, row.rowid, vector);
  }

  linkEntities(memoryId, names, createdAt) {
    const findEntity = this.db.prepare(`SELECT id FROM entities WHERE name = ?`);
    const insertEntity = this.db.prepare(
      `INSERT INTO entities (id, name, created_at) VALUES (?, ?, ?)`
    );
    const link = this.db.prepare(
      `INSERT OR IGNORE INTO memory_entities (memory_id, entity_id) VALUES (?, ?)`
    );

    for (const name of names) {
      const normalized = normalizeEntity(name);
      if (!normalized) continue;
      let row = findEntity.get(normalized);
      if (!row) {
        const entityId = randomUUID();
        insertEntity.run(entityId, normalized, createdAt);
        row = { id: entityId };
      }
      link.run(memoryId, row.id);
    }
  }

  async recall(query, limit = 8, memoryType = null) {
    const tokens = tokenize(query);
    const pool = new Map();

    for (const row of this.ftsCandidates(query, memoryType, limit * 4)) {
      pool.set(row.id, row);
    }
    for (const row of this.entityCandidates(tokens, memoryType, limit * 3)) {
      // Keep any FTS score already on this row instead of overwriting it.
      pool.set(row.id, { ...row, ...(pool.get(row.id) ?? {}), entity_match: true });
    }
    if (this.vectorsReady) {
      // { query: true } marks the search-query side: HTTP mode adds the
      // Qwen3 instruction prefix; stored documents embed raw.
      const queryVector = await embedText(query, { query: true });
      if (queryVector) {
        for (const row of searchEmbeddings(this.db, queryVector, limit * 3, memoryType)) {
          pool.set(row.id, { ...(pool.get(row.id) || {}), ...row });
        }
      }
    }
    if (pool.size === 0) {
      for (const row of this.likeCandidates(query, memoryType, limit)) {
        pool.set(row.id, { ...row, like_match: true });
      }
    }

    const rows = [...pool.values()];
    // bm25() is negative and more negative means a better match; normalize against the best one.
    const maxBm25 = Math.max(0, ...rows.map((r) => (r.fts_raw != null ? -r.fts_raw : 0)));
    const ranked = rows
      .map((row) => this.scoreRow(row, tokens, maxBm25))
      .filter((row) => row.relevant)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return ranked.map((r) => this.formatRow(r));
  }

  entity(name) {
    const normalized = normalizeEntity(name);
    const entityRow = this.db
      .prepare(`SELECT id, name, created_at FROM entities WHERE name = ?`)
      .get(normalized);
    if (!entityRow) return { entity: null, memories: [] };

    const memories = this.db
      .prepare(
        `SELECT m.id, m.type, m.content, m.importance, m.vault_path, m.created_at
         FROM memories m
         JOIN memory_entities me ON me.memory_id = m.id
         WHERE me.entity_id = ?
         ORDER BY m.created_at DESC
         LIMIT 20`
      )
      .all(entityRow.id)
      .map((r) => this.formatRow(r));

    return { entity: entityRow, memories };
  }

  ftsCandidates(query, memoryType, cap) {
    const ftsQuery = ftsQueryFromText(query);
    let sql = `
      SELECT m.id, m.type, m.content, m.importance, m.vault_path, m.created_at,
             bm25(memories_fts) AS fts_raw
      FROM memories_fts
      JOIN memories m ON m.rowid = memories_fts.rowid
      WHERE memories_fts MATCH ?
    `;
    const params = [ftsQuery];
    if (memoryType) {
      sql += ' AND m.type = ?';
      params.push(memoryType);
    }
    sql += ' ORDER BY fts_raw LIMIT ?';
    params.push(cap);
    try {
      return this.db.prepare(sql).all(...params);
    } catch {
      return [];
    }
  }

  entityCandidates(tokens, memoryType, cap) {
    if (tokens.length === 0) return [];
    const placeholders = tokens.map(() => '?').join(', ');
    let sql = `
      SELECT DISTINCT m.id, m.type, m.content, m.importance, m.vault_path, m.created_at,
             NULL AS fts_raw
      FROM memories m
      JOIN memory_entities me ON me.memory_id = m.id
      JOIN entities e ON e.id = me.entity_id
      WHERE e.name IN (${placeholders})
    `;
    const params = [...tokens];
    if (memoryType) {
      sql += ' AND m.type = ?';
      params.push(memoryType);
    }
    sql += ' ORDER BY m.created_at DESC LIMIT ?';
    params.push(cap);
    return this.db.prepare(sql).all(...params);
  }

  likeCandidates(query, memoryType, cap) {
    let sql = `
      SELECT id, type, content, importance, vault_path, created_at, NULL AS fts_raw
      FROM memories WHERE content LIKE ?
    `;
    const params = [`%${query.trim()}%`];
    if (memoryType) {
      sql += ' AND type = ?';
      params.push(memoryType);
    }
    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(cap);
    return this.db.prepare(sql).all(...params);
  }

  scoreRow(row, queryTokens, maxBm25 = 0) {
    const ftsNorm = row.fts_raw != null && maxBm25 > 0 ? -row.fts_raw / maxBm25 : 0;
    const importance = IMPORTANCE_WEIGHT[row.importance] ?? 0.5;
    const recency = recencyBoost(row.created_at);
    const entityBoost = this.entityBoost(row.id, queryTokens);
    // Embeddings are L2-normalized, so cosine similarity = 1 - d^2 / 2.
    const hasVector = this.vectorsReady && row.vector_distance != null;
    const vectorSim = hasVector ? distanceToCosine(row.vector_distance) : 0;
    // A single shared word (e.g. "recipe" in "firmware_recipes") is not a real match:
    // keyword hits must cover at least half of the query's meaningful words.
    const terms = queryTokens.filter((t) => !STOPWORDS.has(t));
    const words = new Set(row.content.toLowerCase().match(/\w+/g) || []);
    const coverage = terms.length ? terms.filter((t) => words.has(t)).length / terms.length : 0;
    // Relevance needs lexical grounding on every path: an FTS hit must cover
    // 60% of the query's meaningful words (2-of-4 incidental overlap like
    // "python"+"list" scored bm25 top-1 against an unrelated MOP), and a
    // vector hit must cover 30% (semantic-only hits on adjacent topics —
    // "kubernetes cluster autoscaling" vs cluster-setup records at sim 0.56 —
    // are noise). Entity matches and the LIKE fallback stay unconditional.
    const relevant =
      entityBoost > 0 ||
      row.like_match === true ||
      (ftsNorm > 0 && coverage >= 0.6) ||
      (vectorSim >= MIN_VECTOR_SIM && coverage >= MIN_VECTOR_COVERAGE);
    const score = hasVector
      ? ftsNorm * 0.35 + entityBoost * 0.25 + vectorSim * 0.25 + recency * 0.1 + importance * 0.05
      : ftsNorm * 0.5 + entityBoost * 0.3 + recency * 0.12 + importance * 0.08;
    return { ...row, score: Math.round(score * 10000) / 10000, relevant };
  }

  entityBoost(memoryId, queryTokens) {
    if (queryTokens.length === 0) return 0;
    const rows = this.db
      .prepare(
        `SELECT e.name FROM entities e
         JOIN memory_entities me ON me.entity_id = e.id
         WHERE me.memory_id = ?`
      )
      .all(memoryId);
    if (rows.length === 0) return 0;
    const names = new Set(rows.map((r) => r.name));
    const hits = queryTokens.filter((t) => names.has(t)).length;
    return Math.min(1, hits / queryTokens.length);
  }

  formatRow(row) {
    return {
      id: row.id,
      type: row.type,
      content: row.content,
      importance: row.importance,
      vault_path: row.vault_path,
      created_at: row.created_at,
      score: row.score ?? null,
    };
  }

  graph() {
    return buildGraph(this.db);
  }

  async reindex() {
    return reindexVault(this);
  }

  runConsolidate(options = {}) {
    return consolidate(this, options);
  }

  forget(ids, options = {}) {
    return forgetMemories(this.db, this.vaultPath, ids, options);
  }

  graph(options = {}) {
    return buildGraph(this.db, options);
  }

  daily(date = null) {
    const d = date || new Date().toISOString().slice(0, 10);
    const rel = `Memory/Daily/${d}.md`;
    const abs = join(this.vaultPath, rel);
    if (!existsSync(abs)) return { date: d, path: rel, content: null };
    return { date: d, path: rel, content: readFileSync(abs, 'utf8') };
  }

  status() {
    const total = this.db.prepare('SELECT COUNT(*) AS n FROM memories').get().n;
    const entities = this.db.prepare('SELECT COUNT(*) AS n FROM entities').get().n;
    const byTypeRows = this.db
      .prepare('SELECT type, COUNT(*) AS n FROM memories GROUP BY type')
      .all();
    const byType = Object.fromEntries(byTypeRows.map((r) => [r.type, r.n]));
    const last = this.db
      .prepare('SELECT created_at FROM memories ORDER BY created_at DESC LIMIT 1')
      .get();
    return {
      version: VERSION,
      total_memories: total,
      total_entities: entities,
      by_type: byType,
      last_created_at: last?.created_at ?? null,
      vault_path: this.vaultPath,
      db_path: this.db.filename ?? null,
      embeddings: {
        enabled: this.vectorsReady,
        mode: embeddingsEnabled() ? embeddingsMode() : 'off',
        model: embedModel(),
        dim: embedDim(),
        url: embedUrl(),
        indexed: this.vectorsReady ? embeddingCount(this.db) : 0,
        error: this.vectorError ?? null,
      },
    };
  }
}

function tokenize(text) {
  return [...new Set((text.toLowerCase().match(/\w+/g) || []).slice(0, 12))];
}

function recencyBoost(iso) {
  const ageDays = (Date.now() - new Date(iso).getTime()) / 86400000;
  return Math.exp(-ageDays / 30);
}

function ftsQueryFromText(text) {
  const tokens = (text.toLowerCase().match(/\w+/g) || []).filter((t) => !STOPWORDS.has(t));
  if (tokens.length === 0) return '""';
  return tokens
    .slice(0, 12)
    .map((t) => `"${t}"`)
    .join(' OR ');
}
