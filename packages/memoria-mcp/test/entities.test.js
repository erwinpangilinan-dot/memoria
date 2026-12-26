import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractEntities, extractEntitiesForDocument, normalizeEntity } from '../src/entities.js';

test('wikilinks and mentions are authoritative', () => {
  const found = extractEntities('[[Sarah]] and [[kitchen counter]] plus @erwin');
  assert.deepEqual(found.sort(), ['erwin', 'kitchen counter', 'sarah']);
});

test('wikilink aliases use the target, not the label', () => {
  assert.deepEqual(extractEntities('see [[Wind River|WRCP]]'), ['wind river']);
});

test('multi-word names are still inferred from prose', () => {
  const found = extractEntities('Erwin Pangilinan runs the cluster on Red Hat hardware.');
  assert.ok(found.includes('erwin pangilinan'));
  assert.ok(found.includes('red hat'));
});

test('a Title Case run does not span a line break', () => {
  // The old \s+ regex glued the heading tail to the paragraph head.
  const found = extractEntities('Purpose\nThis procedure upgrades the node.');
  assert.ok(!found.includes('purpose this'));
});

test('metadata tails are not glued onto the previous line', () => {
  const content = [
    '[MOP] mop_id=x | title=Sample | section=1/7 | Check Dry Run Results',
    'Triggers: dry run, precheck',
  ].join('\n');
  assert.ok(!extractEntities(content).includes('check dry run results triggers'));
});

test('markdown headings are skipped', () => {
  const found = extractEntities('## Check Dry Run Results\n\nrun the command.');
  assert.deepEqual(found, []);
});

test('fenced code blocks are skipped', () => {
  const found = extractEntities('```\nSystem Host List\n```\nplain text here');
  assert.deepEqual(found, []);
});

test('leading imperative verbs are trimmed away', () => {
  assert.ok(!extractEntities('- Add Ericsson to the inventory').includes('add ericsson'));
});

test('trailing grammar is trimmed away', () => {
  const found = extractEntities('Extract Package The archive lands in /tmp.');
  assert.ok(!found.includes('extract package the'));
});

test('long capitalized runs are rejected outright', () => {
  const found = extractEntities('File Name Target Version Firmware Inventory Version Component');
  assert.deepEqual(found, []);
});

test('inference can be disabled for bulk documents', () => {
  const content = 'Zero Touch Deployment on [[Wind River]] via @erwin';
  assert.deepEqual(
    extractEntities(content, { inferTitleCase: false }).sort(),
    ['erwin', 'wind river']
  );
});

test('the document fallback path never infers on bulk [MOP] content', () => {
  // reindex / backfill / reconcile cannot pass infer_entities per caller, so
  // they share this rule: bulk documents keep curated entities only.
  const bulk = '[MOP] mop_id=x | title=Sample\nZero Touch Deployment on [[Wind River]]';
  assert.deepEqual(extractEntitiesForDocument(bulk), ['wind river']);
  // Same body without the bulk marker: inference runs as usual.
  assert.deepEqual(
    extractEntitiesForDocument(bulk.replace('[MOP] ', '')).sort(),
    ['wind river', 'zero touch deployment']
  );
});

test('normalizeEntity collapses case and whitespace', () => {
  assert.equal(normalizeEntity('  Mission   Control  '), 'mission control');
});

test('calendar fragments, action-verb labels, and table nouns infer nothing', () => {
  // Phrases harvested from the 2026-12-26 live-vault reconcile dry-run — the
  // junk this tightening exists to kill. Each must infer zero entities.
  const junk = [
    'Direct Samsung Change Version',
    'Cell Num Excel',
    'Log Location',
    'Failed Task',
    'Precheck Failed',
    'Dashboard Item',
    'Title Case',
    'Uses Playwright',
    'Reboot Router',
    'Spoofcheck Disable',
    'Task Convert',
    'New Deployment Testing',
    'New Workflows',
    'Friday America/New_York',
    'Eastern Standard Time',
  ];
  for (const phrase of junk) {
    const found = extractEntities(phrase);
    assert.deepEqual(found, [], `"${phrase}" should infer nothing, got ${JSON.stringify(found)}`);
  }
});

test('domain terms and person names survive the tightened stopwords', () => {
  const content = [
    'The Central Controller runs the Work Order Employee agent.',
    'Basant Pandey verified the Intel Sapphire Rapids hosts.',
    'Verizon Atlassian Jira tracks the tickets; Cloudflare Tunnel exposes the UI.',
  ].join('\n');
  const found = extractEntities(content);
  for (const want of [
    'central controller',
    'work order employee',
    'basant pandey',
    'intel sapphire rapids',
    'verizon atlassian jira',
    'cloudflare tunnel',
  ]) {
    assert.ok(found.includes(want), `expected "${want}" in ${JSON.stringify(found)}`);
  }
});

test('edge trimming keeps the real entity inside a verb-led fragment', () => {
  // "Locate Central Controller" must not lose the real term to the verb trim,
  // and "Work Order Result" must reduce to the real "work order", not die.
  const found = extractEntities(
    'Locate Central Controller in the topology; the Work Order Result column logs it.'
  );
  assert.ok(found.includes('central controller'));
  assert.ok(found.includes('work order'));
});
