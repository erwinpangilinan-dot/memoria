import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHUNK_MAX_CHARS, needsChunking, splitMemoryContent } from '../src/chunking.js';

const MOP_HEADER =
  '[MOP] mop_id=demo-mop | title=Demo MOP | section=8/15 | Preparation\n' +
  'Triggers: demo upgrade, demo firmware\n' +
  'Entities: [[Network Equipment]], [[Mission Control Dashboard]]';

function pad(n, word = 'lorem ') {
  return word.repeat(n);
}

test('content within the cap is returned unchanged', () => {
  const content = 'A short durable fact about [[Memoria]] that is well under the cap.';
  assert.equal(needsChunking(content), false);
  assert.deepEqual(splitMemoryContent(content), [content]);
});

test('needsChunking respects an explicit cap', () => {
  const content = pad(40); // 200 chars
  assert.equal(needsChunking(content, 150), true);
  assert.equal(needsChunking(content, 250), false);
});

test('oversized MOP content splits at ### headings with header provenance', () => {
  const body = [
    '### Download and Extract',
    '',
    pad(60) + ' download text.',
    '',
    '### Install Python Packages',
    '',
    pad(60) + ' pip install text with python-ilorest-library==3.2.1.',
    '',
    '### Update Inventory',
    '',
    pad(60) + ' hostnames-el140.yaml text.',
  ].join('\n');
  const content = `${MOP_HEADER}\n\n${body}`;
  assert.equal(needsChunking(content, 800), true);

  const chunks = splitMemoryContent(content, { maxChars: 800 });
  assert.ok(chunks.length >= 3, `expected >=3 chunks, got ${chunks.length}`);

  // Every chunk keeps the MOP header lines and carries a part marker.
  for (const [i, chunk] of chunks.entries()) {
    assert.ok(chunk.startsWith('[MOP] mop_id=demo-mop'), 'header line missing');
    assert.ok(chunk.includes('Triggers: demo upgrade'), 'triggers line missing');
    assert.ok(chunk.includes('Entities: [[Network Equipment]]'), 'entities line missing');
    assert.match(chunk, new RegExp(`\\(${i + 1}/${chunks.length}\\)`), `part marker missing in chunk ${i}`);
  }

  // Each heading's own text stays with its heading, and no chunk exceeds the cap
  // once the ~10-char part marker is accounted for.
  const download = chunks.find((c) => c.includes('### Download and Extract'));
  assert.ok(download, 'download heading lost');
  assert.ok(download.includes('download text.'));
  const pip = chunks.find((c) => c.includes('python-ilorest-library==3.2.1'));
  assert.ok(pip, 'pip fact lost');
  assert.ok(pip.includes('### Install Python Packages'));
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 800 + 15, `chunk over cap: ${chunk.length}`);
  }
});

test('no text is lost or duplicated across chunks', () => {
  const body = [
    '### One',
    '',
    pad(50) + 'unique-alpha-token.',
    '',
    '### Two',
    '',
    pad(50) + 'unique-beta-token.',
  ].join('\n');
  const content = `${MOP_HEADER}\n\n${body}`;
  const chunks = splitMemoryContent(content, { maxChars: 700 });
  const joined = chunks.join('\n');
  assert.ok(joined.includes('unique-alpha-token'));
  assert.ok(joined.includes('unique-beta-token'));
  // Body content appears exactly once across chunks (header lines repeat by design).
  const alphaCount = chunks.filter((c) => c.includes('unique-alpha-token')).length;
  assert.equal(alphaCount, 1);
});

test('heading-less oversized content packs whole paragraphs', () => {
  const paras = Array.from(
    { length: 6 },
    (_, i) => `Paragraph ${i}: ${pad(50, 'word ')}end${i}.`
  );
  const content = paras.join('\n\n');
  const chunks = splitMemoryContent(content, { maxChars: 400 });
  assert.ok(chunks.length >= 4, `expected packing into >=4 chunks, got ${chunks.length}`);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 400 + 5, `packed chunk over cap: ${chunk.length}`);
  }
  // Whole paragraphs survive: each paragraph's tail marker is present exactly once.
  for (let i = 0; i < 6; i++) {
    const hits = chunks.filter((c) => c.includes(`end${i}.`)).length;
    assert.equal(hits, 1, `paragraph ${i} lost or duplicated`);
  }
});

test('fenced code blocks are never split, even across blank lines', () => {
  const block = '```bash\nstep one\n\nstep two with a blank line\n\nstep three\n```';
  const content = `Intro sentence.\n\n${block}\n\n${pad(120, 'tail ')}`;
  const chunks = splitMemoryContent(content, { maxChars: 200 });
  for (const chunk of chunks) {
    const fences = (chunk.match(/```/g) || []).length;
    assert.equal(fences % 2, 0, `unbalanced fence in chunk: ${chunk.slice(0, 60)}`);
  }
  // The block stays intact inside exactly one chunk.
  const intact = chunks.filter((c) => c.includes(block)).length;
  assert.equal(intact, 1, 'fenced block was split or duplicated');
});

test('a fence larger than the cap stays whole (cap is best-effort)', () => {
  const huge = '```\n' + pad(300, 'x') + '\n```';
  const content = `${huge}\n\n${pad(50, 'y ')}`;
  const chunks = splitMemoryContent(content, { maxChars: 200 });
  const holder = chunks.find((c) => c.includes(huge));
  assert.ok(holder, 'huge fence lost');
  assert.ok(holder.length > 200, 'expected the atomic fence to exceed the cap');
});

test('non-MOP oversized content splits without injected headers', () => {
  const body = [
    '## Section A',
    '',
    pad(60) + 'alpha-token.',
    '',
    '## Section B',
    '',
    pad(60) + 'beta-token.',
  ].join('\n');
  const chunks = splitMemoryContent(body, { maxChars: 700 });
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(!chunk.includes('(1/'), 'no part markers for non-MOP content');
    assert.ok(!chunk.startsWith('[MOP]'), 'no MOP header injected');
  }
  assert.ok(chunks.some((c) => c.includes('alpha-token')));
  assert.ok(chunks.some((c) => c.includes('beta-token')));
});

test('a single oversized paragraph falls back to sentences, then hard slicing', () => {
  const sentences = Array.from({ length: 20 }, (_, i) => `Sentence number ${i} carries a fact.`);
  const content = sentences.join(' ');
  const chunks = splitMemoryContent(content, { maxChars: 250 });
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 250 + 5, `sentence chunk over cap: ${chunk.length}`);
  }
  // No sentence lost.
  const joined = chunks.join(' ');
  for (let i = 0; i < 20; i++) {
    assert.ok(joined.includes(`Sentence number ${i}`), `sentence ${i} lost`);
  }
});

test('an indivisible oversized run hard-slices without losing characters', () => {
  const content = pad(400, 'abcdefg '); // 3200 chars, no breaks at all
  const chunks = splitMemoryContent(content, { maxChars: 500 });
  assert.ok(chunks.length >= 6);
  assert.equal(chunks.join('').length, content.length, 'hard slice lost characters');
});

test('splitting is idempotent: re-splitting a chunk is a no-op', () => {
  const body = [
    '### One',
    '',
    pad(60) + 'alpha-token.',
    '',
    '### Two',
    '',
    pad(60) + 'beta-token.',
  ].join('\n');
  const chunks = splitMemoryContent(`${MOP_HEADER}\n\n${body}`, { maxChars: 700 });
  for (const chunk of chunks) {
    assert.deepEqual(splitMemoryContent(chunk, { maxChars: 700 }), [chunk]);
  }
});

test('default cap matches the documented constant', () => {
  assert.equal(CHUNK_MAX_CHARS, 1500);
});