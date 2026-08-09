#!/usr/bin/env node
/**
 * Rebuild the entity index and the markdown vault from the SQLite index using
 * the current extraction and file-naming rules.
 *
 * Repairs two problems left by earlier versions:
 *
 *  1. Entity pollution. The old extractor treated any run of Title Case words as
 *     an entity and let matches span line breaks, producing names like
 *     "check dry run results triggers". Those names were also written into each
 *     memory's `entities:` frontmatter, so pruning SQLite alone is not enough --
 *     memoria_reindex would read them straight back in.
 *
 *  2. Overwritten memory files. The vault filename was a 48-character truncation
 *     of the content, so every chunk of one ingested document resolved to the
 *     same path and overwrote its siblings. The index kept all the memories; the
 *     vault kept only the last one written.
 *
 * The SQLite index is treated as the source of truth, so run memoria_reindex
 * first if the vault has hand edits that have not been indexed yet.
 *
 *   node scripts/reconcile-vault.mjs                  # report only
 *   node scripts/reconcile-vault.mjs --apply          # write changes
 *   node scripts/reconcile-vault.mjs --keep "wind river,red hat" --apply
 *
 * --keep protects established entity names that the stricter rules would
 * otherwise drop from documents that are already stored.
 */

import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractEntities, normalizeEntity } from '../packages/memoria-mcp/src/entities.js';
import { ENTITY_DIR, entityPageRel, memoryFileRel } from '../packages/memoria-mcp/src/vault.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const vault = flag('--vault', process.env.MEMORIA_VAULT_PATH || '/app/vault');
const dbFile = flag('--db', process.env.MEMORIA_DB_PATH || join(vault, '.memoria', 'index.db'));
const keep = flag('--keep', '')
  .split(',')
  .map((s) => normalizeEntity(s))
  .filter(Boolean);

const LEGACY_ENTITY_DIRS = ['People', 'Projects'];
const MEMORY_DIRS = ['Facts', 'Episodes'];

if (!existsSync(dbFile)) {
  console.error(`database not found: ${dbFile}`);
  process.exit(1);
}

/** Bulk machine-generated documents carry curated [[wikilinks]]; do not guess on top of them. */
function isBulkDocument(content) {
  return content.startsWith('[MOP] ');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function entitiesFor(content) {
  const names = extractEntities(content, { inferTitleCase: !isBulkDocument(content) });
  // Established names stay linked wherever they are mentioned, so tightening the
  // rules does not silently strip real entities out of documents already stored.
  for (const name of keep) {
    if (new RegExp(`\\b${escapeRegExp(name)}\\b`, 'i').test(content)) names.push(name);
  }
  return [...new Set(names)];
}

function memoryFileBody({ id, type, importance, created_at, content }, entities) {
  const entityYaml = entities.length ? `entities:\n${entities.map((e) => `  - ${e}`).join('\n')}\n` : '';
  return `---\nid: ${id}\ntype: ${type}\nimportance: ${importance}\ncreated_at: ${created_at}\n${entityYaml}---\n\n${content.trim()}\n`;
}

const db = new DatabaseSync(dbFile);
const memories = db
  .prepare('SELECT id, type, content, importance, vault_path, created_at FROM memories')
  .all();

// --- entities -------------------------------------------------------------
const entitiesBefore = db.prepare('SELECT name FROM entities').all().map((r) => r.name);
const live = new Map();
const perMemory = new Map();
for (const row of memories) {
  const names = entitiesFor(row.content).map(normalizeEntity).filter(Boolean);
  perMemory.set(row.id, names);
  for (const name of names) {
    if (!live.has(name)) live.set(name, []);
    live.get(name).push(row.id);
  }
}
const droppedEntities = entitiesBefore.filter((n) => !live.has(n)).sort();
const createdEntities = [...live.keys()].filter((n) => !entitiesBefore.includes(n)).sort();

// --- memory files ---------------------------------------------------------
const targets = new Map(); // memory id -> canonical relative path
for (const row of memories) {
  targets.set(row.id, memoryFileRel(row.type, row.content, row.id, new Date(row.created_at)));
}
const relocated = memories.filter((r) => r.vault_path !== targets.get(r.id));
const shared = db
  .prepare('SELECT vault_path, COUNT(*) AS n FROM memories GROUP BY vault_path HAVING n > 1')
  .all();
const collapsed = shared.reduce((sum, r) => sum + (r.n - 1), 0);

const wanted = new Set([...targets.values()]);
const orphans = [];
for (const dir of MEMORY_DIRS) {
  const abs = join(vault, dir);
  if (!existsSync(abs)) continue;
  for (const name of readdirSync(abs).filter((f) => f.endsWith('.md'))) {
    if (!wanted.has(`${dir}/${name}`)) orphans.push(`${dir}/${name}`);
  }
}

// --- entity pages --------------------------------------------------------
const pageMoves = [];
const pageDeletes = [];
for (const dir of LEGACY_ENTITY_DIRS) {
  const abs = join(vault, dir);
  if (!existsSync(abs)) continue;
  for (const name of readdirSync(abs).filter((f) => f.endsWith('.md'))) {
    const raw = readFileSync(join(abs, name), 'utf8');
    const entityName = raw.match(/^name:\s*(.+)$/m)?.[1]?.trim();
    if (entityName && live.has(normalizeEntity(entityName))) {
      pageMoves.push({ from: `${dir}/${name}`, to: entityPageRel(entityName) });
    } else {
      pageDeletes.push(`${dir}/${name}`);
    }
  }
}

console.log(`memories:                 ${memories.length}`);
console.log(`entities before:          ${entitiesBefore.length}`);
console.log(`entities after:           ${live.size}  (-${droppedEntities.length} +${createdEntities.length})`);
console.log(`memory files to rewrite:  ${relocated.length}`);
console.log(`  overwritten by a sibling: ${collapsed} memories across ${shared.length} shared paths`);
console.log(`stale memory files:       ${orphans.length}`);
console.log(`entity pages to ${ENTITY_DIR}/:  ${pageMoves.length}`);
console.log(`entity pages to delete:   ${pageDeletes.length}`);

if (droppedEntities.length) {
  console.log(`\ndropping entities:\n${droppedEntities.map((n) => '  - ' + n).join('\n')}`);
}
if (createdEntities.length) {
  console.log(`\ncreating entities:\n${createdEntities.map((n) => '  + ' + n).join('\n')}`);
}

if (!apply) {
  console.log('\nreport only. re-run with --apply to write changes.');
  process.exit(0);
}

db.exec('DELETE FROM memory_entities');
db.exec('DELETE FROM entities');
const insertEntity = db.prepare('INSERT INTO entities (id, name, created_at) VALUES (?, ?, ?)');
const link = db.prepare('INSERT OR IGNORE INTO memory_entities (memory_id, entity_id) VALUES (?, ?)');
const now = new Date().toISOString();
const entityIds = new Map();
for (const name of live.keys()) {
  const id = randomUUID();
  insertEntity.run(id, name, now);
  entityIds.set(name, id);
}
for (const [memoryId, names] of perMemory) {
  for (const name of names) link.run(memoryId, entityIds.get(name));
}

const setPath = db.prepare('UPDATE memories SET vault_path = ? WHERE id = ?');
let written = 0;
for (const row of memories) {
  const rel = targets.get(row.id);
  const abs = join(vault, rel);
  mkdirSync(dirname(abs), { recursive: true });
  const body = memoryFileBody(row, perMemory.get(row.id));
  if (!existsSync(abs) || readFileSync(abs, 'utf8') !== body) {
    writeFileSync(abs, body, 'utf8');
    written++;
  }
  if (row.vault_path !== rel) setPath.run(rel, row.id);
}
for (const rel of orphans) rmSync(join(vault, rel), { force: true });

mkdirSync(join(vault, ENTITY_DIR), { recursive: true });
let moved = 0;
let skipped = 0;
for (const { from, to } of pageMoves) {
  const target = join(vault, to);
  if (existsSync(target)) {
    skipped++;
    continue;
  }
  renameSync(join(vault, from), target);
  moved++;
}
for (const rel of pageDeletes) rmSync(join(vault, rel), { force: true });

// Entities that gained links during reconciliation have no page yet.
let pagesCreated = 0;
for (const [name, memoryIds] of live) {
  const target = join(vault, entityPageRel(name));
  if (existsSync(target)) continue;
  const title = name.replace(/\b\w/g, (c) => c.toUpperCase());
  const links = memoryIds
    .map((id) => targets.get(id))
    .filter(Boolean)
    .map((rel) => `- [[${rel.replace(/\.md$/, '')}|${rel}]]`)
    .join('\n');
  writeFileSync(
    target,
    `---\ntype: entity\nname: ${name}\n---\n\n# ${title}\n\n## Linked memories\n\n${links}\n`,
    'utf8'
  );
  pagesCreated++;
}

console.log('\napplied.');
console.log(`  entities rebuilt:      ${live.size}`);
console.log(`  memory files written:  ${written}`);
console.log(`  stale files removed:   ${orphans.length}`);
console.log(`  entity pages moved:    ${moved}${skipped ? ` (${skipped} skipped, target exists)` : ''}`);
console.log(`  entity pages created:  ${pagesCreated}`);
console.log(`  entity pages deleted:  ${pageDeletes.length}`);
console.log('\nrun memoria_reindex afterwards to refresh embeddings for moved files.');
