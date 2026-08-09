import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ENTITY_DIR, entityPageRel, memoryFileRel, slugify } from '../src/vault.js';

const CHUNK_A = '[MOP] mop_id=samsung-udu-vdu-application-upgrade | section=1/7 | Prerequisites';
const CHUNK_B = '[MOP] mop_id=samsung-udu-vdu-application-upgrade | section=2/7 | Dry run';

test('memories sharing a long prefix get distinct files', () => {
  // These two slugify identically once truncated, which used to make one chunk
  // overwrite the other on disk.
  assert.equal(slugify(CHUNK_A), slugify(CHUNK_B));
  const a = memoryFileRel('semantic', CHUNK_A, '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  const b = memoryFileRel('semantic', CHUNK_B, '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  assert.notEqual(a, b);
});

test('semantic memories land in Facts/', () => {
  const rel = memoryFileRel('semantic', 'a note', 'abcdef12-3456-4789-8abc-def123456789');
  assert.match(rel, /^Facts\/a-note-abcdef12\.md$/);
});

test('episodic memories land in Episodes/ under their created date', () => {
  const rel = memoryFileRel(
    'episodic',
    'keys on the counter',
    'abcdef12-3456-4789-8abc-def123456789',
    new Date('2026-07-06T10:00:00Z')
  );
  assert.match(rel, /^Episodes\/2026-07-06-keys-on-the-counter-abcdef12\.md$/);
});

test('entity pages all share one neutral directory', () => {
  assert.equal(ENTITY_DIR, 'Entities');
  // "mission control dashboard" is not a person, and the server cannot tell.
  assert.equal(entityPageRel('Mission Control Dashboard'), 'Entities/mission-control-dashboard.md');
  assert.equal(entityPageRel('Erwin Pangilinan'), 'Entities/erwin-pangilinan.md');
  assert.equal(entityPageRel('Memory Project'), 'Entities/memory-project.md');
});
