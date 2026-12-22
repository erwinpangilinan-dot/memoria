#!/usr/bin/env node
// Re-chunk oversized semantic memories into heading-aligned chunks (board task
// d1342780, chunk-splitting backlog item). Dry-run by default; --apply writes.
//
//   node scripts/rechunk-vault.mjs                          # report only
//   node scripts/rechunk-vault.mjs --apply                 # write changes
//   node scripts/rechunk-vault.mjs --max-chars 1200 --apply
//
// Env: MEMORIA_VAULT_PATH (default ./vault), MEMORIA_DB_PATH (default
// <vault>/.memoria/index.db). Embeddings are best-effort: when the native
// deps load (the service container), each new chunk is embedded immediately;
// otherwise run `memoria_reindex` afterwards to backfill vectors. The database
// is backed up beside itself before any --apply write.
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { planRechunk, applyRechunk } from '../src/rechunk.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const vault = flag('--vault', process.env.MEMORIA_VAULT_PATH || join(process.cwd(), 'vault'));
const dbFile = flag('--db', process.env.MEMORIA_DB_PATH || join(vault, '.memoria', 'index.db'));
const maxChars = Number(flag('--max-chars', 1500));

const { MemoryStore } = await import('../src/store.js');
const store = new MemoryStore(dbFile, vault);

const plan = planRechunk({ db: store.db, vaultPath: vault, maxChars });
const totalChunks = plan.reduce((sum, entry) => sum + entry.chunks.length, 0);
console.log(
  `planned: ${plan.length} memories -> ${totalChunks} chunks (cap ${maxChars} chars, ` +
    `embeddings ${store.vectorsReady ? 'on' : 'off'})`
);

const shown = plan.slice(0, 20);
for (const entry of shown) {
  const sizes = entry.chunks.map((c) => c.length).join('/');
  console.log(
    `  ${entry.vault_path} (${entry.content.length} chars -> ${entry.chunks.length}: ${sizes})`
  );
}
if (plan.length > shown.length) console.log(`  ... and ${plan.length - shown.length} more`);

if (!apply) {
  console.log('dry run — re-run with --apply to write');
  process.exit(0);
}

const backup = `${dbFile}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
copyFileSync(dbFile, backup);
console.log(`backup: ${backup}`);

const summary = await applyRechunk({
  db: store.db,
  vaultPath: vault,
  plan,
  embedOne: store.vectorsReady ? (id, content) => store.embedMemoryId(id, content) : null,
});
console.log(
  `applied: created ${summary.created}, deleted ${summary.deleted}, ` +
    `embed_failed ${summary.embed_failed}`
);
if (summary.embed_failed > 0) {
  console.log('run memoria_reindex to backfill the missing vectors');
}