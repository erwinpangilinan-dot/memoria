import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { extractEntitiesForDocument } from './entities.js';
import { isIgnored, loadIgnorePatterns } from './ignore.js';
import { parseVaultFile } from './vault.js';
import { hasEmbedding } from './vectors.js';

function walkMarkdown(dir, root, out = []) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) {
      if (name === '.memoria' || name === '.brain') continue;
      walkMarkdown(abs, root, out);
      continue;
    }
    if (name.endsWith('.md')) out.push(relative(root, abs).replace(/\\/g, '/'));
  }
  return out;
}

export async function reindexVault(store) {
  const vault = store.vaultPath;
  const patterns = loadIgnorePatterns(vault);
  const files = walkMarkdown(vault, vault).filter((rel) => !isIgnored(rel, patterns));

  const seen = new Set();
  let added = 0;
  let updated = 0;
  let skipped = 0;
  let embedded = 0;
  // One unreachable embedding endpoint must not abort the whole sweep: count
  // the failures, keep indexing, and report them honestly. A re-run backfills
  // (memories without embeddings are re-embedded).
  let embedErrors = 0;
  let lastEmbedError = null;

  const embedOrCount = async (id, content) => {
    try {
      await store.embedMemoryId(id, content);
      embedded++;
    } catch (err) {
      embedErrors++;
      lastEmbedError ??= err.message;
    }
  };

  for (const rel of files) {
    const parsed = parseVaultFile(join(vault, rel));
    if (!parsed) {
      skipped++;
      continue;
    }
    seen.add(parsed.id);

    const row = store.db.prepare('SELECT id, content, vault_path FROM memories WHERE id = ?').get(parsed.id);
    if (!row) {
      store.db
        .prepare(
          `INSERT INTO memories (id, type, content, importance, vault_path, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(parsed.id, parsed.type, parsed.content, parsed.importance, rel, parsed.created_at);
      const names = parsed.entities.length ? parsed.entities : extractEntitiesForDocument(parsed.content);
      store.linkEntities(parsed.id, names, parsed.created_at);
      await embedOrCount(parsed.id, parsed.content);
      added++;
      continue;
    }

    if (row.content !== parsed.content || row.vault_path !== rel) {
      store.db
        .prepare(
          `UPDATE memories SET type = ?, content = ?, importance = ?, vault_path = ?, created_at = ?
           WHERE id = ?`
        )
        .run(parsed.type, parsed.content, parsed.importance, rel, parsed.created_at, parsed.id);
      const names = parsed.entities.length ? parsed.entities : extractEntitiesForDocument(parsed.content);
      store.linkEntities(parsed.id, names, parsed.created_at);
      await embedOrCount(parsed.id, parsed.content);
      updated++;
    } else if (store.vectorsReady && !hasEmbedding(store.db, parsed.id)) {
      await embedOrCount(parsed.id, parsed.content);
    }
  }

  return {
    scanned: files.length,
    added,
    updated,
    skipped,
    embedded,
    embed_errors: embedErrors,
    ...(lastEmbedError ? { last_embed_error: lastEmbedError } : {}),
    indexed_ids: seen.size,
    ignored_patterns: patterns.length,
  };
}
