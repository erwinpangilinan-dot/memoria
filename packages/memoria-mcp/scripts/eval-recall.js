// Golden-query check for recall quality.
// Each case in eval/golden-cases.json names text that must appear in the top-K results,
// or (expect: null) an empty result list for off-topic queries.
// Usage: MEMORIA_DB_PATH=... MEMORIA_VAULT_PATH=... node scripts/eval-recall.js [cases.json]
import { readFileSync } from 'node:fs';
import { MemoryStore } from '../src/store.js';

const TOP_K = 3;
const casesFile = process.argv[2] ?? new URL('../eval/golden-cases.json', import.meta.url);
const CASES = JSON.parse(readFileSync(casesFile, 'utf8'));

const store = new MemoryStore(
  process.env.MEMORIA_DB_PATH ?? '/app/vault/.memoria/index.db',
  process.env.MEMORIA_VAULT_PATH ?? '/app/vault'
);

const byCategory = {};
const latencies = [];
let failed = 0;
for (const { category, query, expect } of CASES) {
  const started = performance.now();
  const results = await store.recall(query, TOP_K);
  latencies.push(performance.now() - started);
  const ok = expect === null
    ? results.length === 0
    : results.slice(0, TOP_K).some((r) => r.content.includes(expect));
  if (!ok) failed += 1;
  const bucket = (byCategory[category] ??= { pass: 0, total: 0 });
  bucket.total += 1;
  if (ok) bucket.pass += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} [${category}] ${query} (got ${results.length})`);
}

console.log('--- by category');
for (const [name, { pass, total }] of Object.entries(byCategory)) {
  console.log(`${name}: ${pass}/${total}`);
}
latencies.sort((a, b) => a - b);
const p50 = latencies[Math.floor(latencies.length / 2)].toFixed(0);
const p95 = latencies[Math.floor(latencies.length * 0.95)].toFixed(0);
console.log(`latency ms p50=${p50} p95=${p95}`);
console.log(`${CASES.length - failed}/${CASES.length} passed`);
process.exit(failed ? 1 : 0);
