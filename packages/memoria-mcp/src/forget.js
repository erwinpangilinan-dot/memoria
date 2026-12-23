import { existsSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

function preview(row) {
  return {
    id: row.id,
    type: row.type,
    importance: row.importance,
    vault_path: row.vault_path,
    created_at: row.created_at,
    content_preview: row.content.slice(0, 160),
  };
}

/**
 * Delete one vault file, guarded against traversal outside the vault root.
 * Returns whether a file was removed. Shared by deleteMemory() and the
 * consolidate promote path, which moves a file and must not leave the
 * original behind.
 */
export function removeVaultFile(vaultPath, rel) {
  if (!rel) return false;
  const abs = resolve(join(vaultPath, rel));
  const root = resolve(vaultPath);
  if (abs.startsWith(root + sep) && existsSync(abs)) {
    rmSync(abs);
    return true;
  }
  return false;
}

/**
 * Permanently delete one memory: the DB row (FTS and vector entries are cleaned
 * by their DELETE triggers), the entity links (the schema's ON DELETE CASCADE
 * is inert — PRAGMA foreign_keys is never enabled), and the vault markdown file
 * (a surviving file would be re-imported by memoria_reindex). Unknown ids are
 * reported, not fatal.
 */
export function deleteMemory(db, vaultPath, id) {
  const row = db.prepare('SELECT id, vault_path FROM memories WHERE id = ?').get(id);
  if (!row) return { id, status: 'not_found' };
  db.prepare('DELETE FROM memory_entities WHERE memory_id = ?').run(id);
  db.prepare('DELETE FROM memories WHERE id = ?').run(id);
  const file_removed = removeVaultFile(vaultPath, row.vault_path);
  return { id, status: 'deleted', file_removed };
}

/**
 * Sanitize the vault: dry-run (default) previews what would be deleted; apply
 * removes each memory via deleteMemory().
 */
export function forgetMemories(db, vaultPath, ids, { dryRun = true } = {}) {
  if (dryRun) {
    const would_delete = [];
    const missing = [];
    const stmt = db.prepare(
      'SELECT id, type, content, importance, vault_path, created_at FROM memories WHERE id = ?'
    );
    for (const id of ids) {
      const row = stmt.get(id);
      if (row) would_delete.push(preview(row));
      else missing.push(id);
    }
    return { dry_run: true, would_delete, missing };
  }
  const results = ids.map((id) => deleteMemory(db, vaultPath, id));
  return {
    dry_run: false,
    deleted: results.filter((r) => r.status === 'deleted').length,
    results,
  };
}