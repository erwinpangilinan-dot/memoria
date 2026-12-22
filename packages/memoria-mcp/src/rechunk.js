/**
 * Re-chunk oversized semantic memories into heading-aligned chunks.
 *
 * Kept self-contained (node:sqlite + vault helpers + the chunking library) so
 * it runs on hosts where the embedding native deps do not load: embedding is
 * an optional `embedOne` callback, and `memoria_reindex` backfills any chunk
 * row that ended up without a vector (its hasEmbedding branch re-embeds
 * unchanged files).
 *
 * Episodic memories are skipped on purpose: they are linked from Memory/Daily
 * notes by vault path, and rewriting them would orphan those lines. The
 * ambiguous-chunk failures the re-chunk targets (MOP ingest, long facts) are
 * semantic.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeMemoryFile } from './vault.js';
import { CHUNK_MAX_CHARS, needsChunking, splitMemoryContent } from './chunking.js';

/** Plan: every semantic memory over the cap, with its split chunks and entities. */
export function planRechunk({ db, vaultPath, maxChars = CHUNK_MAX_CHARS }) {
  const rows = db
    .prepare(
      `SELECT id, type, content, importance, vault_path, created_at
         FROM memories WHERE type = 'semantic'`
    )
    .all();
  const plan = [];
  for (const row of rows) {
    if (!needsChunking(row.content, maxChars)) continue;
    const entities = db
      .prepare(
        `SELECT e.name FROM entities e
           JOIN memory_entities me ON me.entity_id = e.id
          WHERE me.memory_id = ?`
      )
      .all(row.id)
      .map((r) => r.name);
    plan.push({ ...row, entities, chunks: splitMemoryContent(row.content, { maxChars }) });
  }
  return plan;
}

/**
 * Apply a plan: write each chunk as a new memory (preserving type, importance,
 * created_at, and entity links), then remove the original row and vault file.
 * FTS stays in sync through the memories triggers. Returns a summary; with
 * `dryRun: true` nothing is written.
 */
export async function applyRechunk({ db, vaultPath, plan, embedOne = null, dryRun = false }) {
  const summary = { planned: plan.length, created: 0, deleted: 0, embed_failed: 0 };
  if (dryRun) return summary;

  for (const entry of plan) {
    for (const chunk of entry.chunks) {
      const id = randomUUID();
      const rel = writeMemoryFile(vaultPath, entry.type, chunk, entry.importance, id, entry.entities);
      db.prepare(
        `INSERT INTO memories (id, type, content, importance, vault_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(id, entry.type, chunk, entry.importance, rel, entry.created_at);
      for (const name of entry.entities) {
        const entity = db.prepare('SELECT id FROM entities WHERE name = ?').get(name);
        if (entity) {
          db.prepare('INSERT OR IGNORE INTO memory_entities (memory_id, entity_id) VALUES (?, ?)').run(
            id,
            entity.id
          );
        }
      }
      if (embedOne) {
        try {
          await embedOne(id, chunk);
        } catch {
          // Best effort: reindex backfills missing vectors later.
          summary.embed_failed += 1;
        }
      }
      summary.created += 1;
    }

    db.prepare('DELETE FROM memory_entities WHERE memory_id = ?').run(entry.id);
    db.prepare('DELETE FROM memories WHERE id = ?').run(entry.id);
    const oldPath = join(vaultPath, entry.vault_path);
    if (existsSync(oldPath)) rmSync(oldPath, { force: true });
    summary.deleted += 1;
  }
  return summary;
}