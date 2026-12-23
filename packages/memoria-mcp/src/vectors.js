import * as sqliteVec from 'sqlite-vec';
import { embedDim, embedModel, embeddingsEnabled } from './config.js';
import { vectorToBlob } from './embed.js';

/**
 * sqlite-vec returns the L2 distance between L2-normalized vectors.
 * For unit vectors, cosine similarity = 1 - d^2 / 2.
 */
export function distanceToCosine(d) {
  return Math.max(0, 1 - (d * d) / 2);
}

export function initVectorExtension(db) {
  // The vec0 extension must be loaded into *each* connection. A module-level
  // "already loaded" flag left every database after the first without vectors
  // (sqlite-vec is per-connection, not global), so vector search silently
  // degraded to FTS-only. Load per database instead.
  if (!embeddingsEnabled()) return false;
  sqliteVec.load(db);
  return true;
}

export function ensureVectorSchema(db) {
  // The vec0 dimension is fixed at CREATE TABLE time, and vectors from a
  // different embedding model live in an incompatible space. Track the model
  // and dimension the table was built with in embed_meta; any mismatch drops
  // and rebuilds the table so a config swap (e.g. MiniLM-384 -> Strata
  // qwen3-1024) can never score old-space vectors against new-space queries.
  // Reindex backfills embeddings for memories left without one.
  db.exec(`
    CREATE TABLE IF NOT EXISTS embed_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      embed_model TEXT NOT NULL,
      embed_dim INTEGER NOT NULL
    );
  `);
  const row = db.prepare('SELECT embed_model, embed_dim FROM embed_meta').get();
  const model = embedModel();
  const dim = embedDim();
  const stale = !row || row.embed_model !== model || row.embed_dim !== dim;

  if (stale) db.exec('DROP TABLE IF EXISTS memory_embeddings');

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_embeddings USING vec0(
      embedding float[${dim}]
    );

    CREATE TRIGGER IF NOT EXISTS memories_ad_vec AFTER DELETE ON memories BEGIN
      DELETE FROM memory_embeddings WHERE rowid = old.rowid;
    END;
  `);

  if (stale) {
    db.prepare(
      `INSERT INTO embed_meta (id, embed_model, embed_dim) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE
       SET embed_model = excluded.embed_model, embed_dim = excluded.embed_dim`
    ).run(model, dim);
  }
  return { recreated: stale, model, dim };
}

export function upsertEmbedding(db, rowid, vector) {
  if (!vector) return;
  db.prepare('DELETE FROM memory_embeddings WHERE rowid = ?').run(rowid);
  db.prepare('INSERT INTO memory_embeddings(rowid, embedding) VALUES (?, ?)').run(
    BigInt(rowid),
    vectorToBlob(vector)
  );
}

export function searchEmbeddings(db, queryVector, limit, memoryType = null) {
  let sql = `
    SELECT m.id, m.type, m.content, m.importance, m.vault_path, m.created_at,
           vec.distance AS vector_distance
    FROM memory_embeddings vec
    JOIN memories m ON m.rowid = vec.rowid
    WHERE vec.embedding MATCH ? AND k = ?
  `;
  const params = [vectorToBlob(queryVector), limit];
  if (memoryType) {
    sql += ' AND m.type = ?';
    params.push(memoryType);
  }
  sql += ' ORDER BY vec.distance';
  try {
    return db.prepare(sql).all(...params);
  } catch {
    return [];
  }
}

export function embeddingCount(db) {
  try {
    return db.prepare('SELECT COUNT(*) AS n FROM memory_embeddings').get().n;
  } catch {
    return 0;
  }
}

export function hasEmbedding(db, memoryId) {
  try {
    const row = db.prepare('SELECT rowid FROM memories WHERE id = ?').get(memoryId);
    if (!row) return false;
    return !!db.prepare('SELECT 1 AS ok FROM memory_embeddings WHERE rowid = ?').get(row.rowid);
  } catch {
    return false;
  }
}
