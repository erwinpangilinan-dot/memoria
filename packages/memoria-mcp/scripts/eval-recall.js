// Golden-query check for recall quality.
// Each case in eval/golden-cases.json names text that must appear in the top-K results,
// or (expect: null) an empty result list for off-topic queries.
// Usage: MEMORIA_DB_PATH=... MEMORIA_VAULT_PATH=... node scripts/eval-recall.js [cases.json]
import { readFileSync } from 'node:fs';
import { MemoryStore } from '../src/store.js';

// Eval protocol depth. The golden set was measured at K=3; the /answer
// retrieval loop will page deeper, so EVAL_TOP_K lets the same cases be
// checked at the depth the feature actually uses.
const TOP_K = Number(process.env.EVAL_TOP_K) || 3;
const casesFile = process.argv[2] ?? new URL('../eval/golden-cases.json', import.meta.url);
const CASES = JSON.parse(readFileSync(casesFile, 'utf8'));

const store = new MemoryStore(
  process.env.MEMORIA_DB_PATH ?? '/app/vault/.memoria/index.db',
  process.env.MEMORIA_VAULT_PATH ?? '/app/vault'
);

const byCategory = {};
const latencies = [];
const matchedSizes = [];
let failed = 0;
for (const { category, query, expect } of CASES) {
  const started = performance.now();
  const results = await store.recall(query, TOP_K);
  latencies.push(performance.now() - started);
  const match = expect === null
    ? null
    : results.slice(0, TOP_K).find((r) => r.content.includes(expect));
  const ok = expect === null ? results.length === 0 : Boolean(match);
  if (match) matchedSizes.push(match.content.length);
  if (!ok) failed += 1;
  const bucket = (byCategory[category] ??= { pass: 0, total: 0 });
  bucket.total += 1;
  if (ok) bucket.pass += 1;
  console.log(
    `${ok ? 'PASS' : 'FAIL'} [${category}] ${query} (got ${results.length}${match ? `, matched ${match.content.length} chars` : ''})`
  );
}

console.log('--- by category');
for (const [name, { pass, total }] of Object.entries(byCategory)) {
  console.log(`${name}: ${pass}/${total}`);
}
latencies.sort((a, b) => a - b);
const p50 = latencies[Math.floor(latencies.length / 2)].toFixed(0);
const p95 = latencies[Math.floor(latencies.length * 0.95)].toFixed(0);
console.log(`latency ms p50=${p50} p95=${p95}`);
if (matchedSizes.length) {
  const avg = Math.round(matchedSizes.reduce((a, b) => a + b, 0) / matchedSizes.length);
  console.log(
    `matched chunk chars avg=${avg} min=${Math.min(...matchedSizes)} max=${Math.max(...matchedSizes)} (n=${matchedSizes.length})`
  );
}
console.log(`${CASES.length - failed}/${CASES.length} passed`);
process.exit(failed ? 1 : 0);
