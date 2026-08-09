import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractEntities, normalizeEntity } from '../src/entities.js';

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

test('normalizeEntity collapses case and whitespace', () => {
  assert.equal(normalizeEntity('  Mission   Control  '), 'mission control');
});
