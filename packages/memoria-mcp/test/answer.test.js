import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answer, chatCompletion } from '../src/answer.js';

const mem = (id, content, score) => ({
  id, type: 'semantic', content, importance: 'high',
  vault_path: `vault/${id}.md`, created_at: '2026-12-01T00:00:00.000Z', score,
});

function stubStore(hitsByQuery, entityHits) {
  const calls = [];
  return {
    async recall(q, limit) { calls.push(['recall', q]); return hitsByQuery[q] ?? []; },
    async entity(name) { calls.push(['entity', name]); return entityHits[name] ?? []; },
  };
}

function stubChat(planJson, composeText, log) {
  return async (messages) => {
    const text = messages.map((m) => m.content).join('\n');
    const kind = text.includes('queries') ? 'plan' : 'compose';
    log.push(kind);
    return kind === 'plan' ? planJson : composeText;
  };
}

test('happy path plans, retrieves, and composes a cited answer', async () => {
  const question = 'How do nightly backups rotate?';
  const log = [];
  const store = stubStore(
    {
      'backup schedule': [
        mem('m1', 'Backups run nightly at midnight.', 0.9),
        mem('m2', 'Rotation keeps seven days of copies.', 0.7),
      ],
    },
    {},
  );
  const chat = stubChat(
    '{"queries": ["backup schedule"]}',
    'Backups run nightly [1] and rotation keeps seven days [2].',
    log,
  );
  const result = await answer(store, question, { chat });
  assert.equal(result.answer, 'Backups run nightly [1] and rotation keeps seven days [2].');
  assert.deepEqual(result.queries, ['backup schedule']);
  assert.equal(result.citations[0].id, 'm1');
  assert.equal(result.citations[0].vault_path, 'vault/m1.md');
  assert.equal(result.citations[0].score, 0.9);
  assert.equal(result.citations[0].excerpt, 'Backups run nightly at midnight.');
  assert.deepEqual(log, ['plan', 'compose']);
  assert.equal(result.llm.model, 'qwen4-35b-a3b-iq4');
});

test('garbage plan JSON falls back to the whole question', async () => {
  const question = 'Why did the image build fail?';
  const log = [];
  const store = stubStore({ [question]: [mem('m1', 'The build failed on a missing layer.', 0.8)] }, {});
  const chat = stubChat('not json', 'The build failed on a missing layer [1].', log);
  const result = await answer(store, question, { chat });
  assert.deepEqual(result.queries, [question]);
  assert.equal(result.answer, 'The build failed on a missing layer [1].');
  assert.deepEqual(log, ['plan', 'compose']);
});

test('unknown citation markers are dropped from citations', async () => {
  const log = [];
  const store = stubStore({ 'only topic': [mem('m1', 'One single memory exists here.', 0.5)] }, {});
  const chat = stubChat('{"queries": ["only topic"]}', 'The answer is [1] and maybe also [3].', log);
  const result = await answer(store, 'What is the answer?', { chat });
  assert.equal(result.citations.length, 1);
  assert.ok(result.answer.includes('[1]'));
});

test('candidates map every [n] marker to its source memory, cited or not', async () => {
  const log = [];
  const store = stubStore(
    {
      'backup schedule': [
        mem('m1', 'Backups run nightly at midnight.', 0.9),
        mem('m2', 'Rotation keeps seven days of copies.', 0.7),
        mem('m3', 'An uncited third memory.', 0.5),
      ],
    },
    {},
  );
  const chat = stubChat(
    '{"queries": ["backup schedule"]}',
    'Backups run nightly [1]; rotation keeps seven days [2].',
    log,
  );
  const result = await answer(store, 'How do nightly backups rotate?', { chat });
  // All ranked candidates are exposed in marker order — the uncited m3 included.
  assert.deepEqual(result.candidates, [
    { id: 'm1', vault_path: 'vault/m1.md' },
    { id: 'm2', vault_path: 'vault/m2.md' },
    { id: 'm3', vault_path: 'vault/m3.md' },
  ]);
  // Each [n] in the answer resolves to candidates[n - 1], matching citations.
  const markers = [...result.answer.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
  assert.deepEqual(markers, [1, 2]);
  assert.equal(result.candidates[markers[0] - 1].id, result.citations[0].id);
  assert.equal(result.candidates[markers[1] - 1].id, result.citations[1].id);
});

test('no_results answers carry an empty candidates array', async () => {
  const log = [];
  const store = stubStore({}, {});
  const chat = stubChat('{"queries": ["nothing here"]}', 'never', log);
  const result = await answer(store, 'What is the airspeed of an unladen swallow?', { chat });
  assert.deepEqual(result.candidates, []);
});

test('empty retrieval returns no_results without composing', async () => {
  const log = [];
  const store = stubStore({}, {});
  const chat = stubChat('{"queries": ["nothing here"]}', 'This text must never be used.', log);
  const result = await answer(store, 'What is the airspeed of an unladen swallow?', { chat });
  assert.equal(result.answer, null);
  assert.equal(result.no_results, true);
  assert.deepEqual(result.citations, []);
  assert.deepEqual(log, ['plan']);
  assert.equal(result.rounds, 1);
});

test('retrieval loop stops early when a round adds nothing new', async () => {
  const log = [];
  const store = stubStore({ 'same topic': [mem('m1', 'plain lowercase note about nightly backups', 0.6)] }, {});
  const chat = stubChat('{"queries": ["same topic"]}', 'Backups run nightly [1].', log);
  const result = await answer(store, 'When do backups run?', { chat });
  assert.equal(result.rounds, 1);
});

test('a failing chat call propagates — answer never fabricates a fallback', async () => {
  const store = stubStore({}, {});
  const downChat = async () => { throw new Error('fetch failed'); };
  await assert.rejects(answer(store, 'anything', { chat: downChat }), /fetch failed/);
});

test('overlapping recall results dedupe by id keeping the best score', async () => {
  const log = [];
  const store = stubStore({
    alpha: [mem('m1', 'first note about alpha', 0.4), mem('m2', 'shared note', 0.3)],
    beta: [mem('m1', 'first note about alpha', 0.8), mem('m3', 'beta note', 0.5)],
  }, {});
  const chat = stubChat('{"queries": ["alpha", "beta"]}', 'Merged facts [1] [2].', log);
  const result = await answer(store, 'Tell me about alpha and beta.', { chat });
  assert.deepEqual(result.citations.map((c) => c.id), ['m1', 'm3']);
  assert.equal(result.citations[0].score, 0.8);
});

test('empty or whitespace question throws question is required', async () => {
  const store = stubStore({}, {});
  await assert.rejects(answer(store, ''), /question is required/);
  await assert.rejects(answer(store, '   '), /question is required/);
});

test('chatCompletion posts to the endpoint and returns the completion text', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'pong' } }] }) };
  };
  const text = await chatCompletion([{ role: 'user', content: 'ping' }], {
    fetchImpl,
    base_url: 'http://example.test:1234/v1',
    model: 'test-model',
    api_key: 'secret',
  });
  assert.equal(text, 'pong');
  assert.equal(calls[0].url, 'http://example.test:1234/v1/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer secret');
  assert.equal(JSON.parse(calls[0].init.body).model, 'test-model');
});

test('chatCompletion omits the Authorization header when no key is set', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'pong' } }] }) };
  };
  await chatCompletion([{ role: 'user', content: 'ping' }], {
    fetchImpl,
    base_url: 'http://example.test:1234/v1',
  });
  assert.equal(calls[0].init.headers.Authorization, undefined);
});

test('chatCompletion names the endpoint when the request fails', async () => {
  const fetchImpl = async () => { throw new Error('ECONNREFUSED'); };
  await assert.rejects(
    chatCompletion([{ role: 'user', content: 'ping' }], { fetchImpl }),
    /192\.168\.1\.97:8081\/v1\/chat\/completions/,
  );
});

test('chatCompletion reports HTTP 401 with the API-key fix path', async () => {
  const fetchImpl = async () => ({ ok: false, status: 401 });
  await assert.rejects(
    chatCompletion([{ role: 'user', content: 'ping' }], { fetchImpl }),
    /HTTP 401[\s\S]*MEMORIA_LLM_API_KEY/,
  );
});

test('chatCompletion reports HTTP 404 with the model fix path', async () => {
  const fetchImpl = async () => ({ ok: false, status: 404 });
  await assert.rejects(
    chatCompletion([{ role: 'user', content: 'ping' }], { fetchImpl }),
    /HTTP 404[\s\S]*MEMORIA_LLM_MODEL/,
  );
});

test('chatCompletion flags an unusable 200 response instead of calling it unreachable', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: null } }] }) });
  await assert.rejects(
    chatCompletion([{ role: 'user', content: 'ping' }], { fetchImpl }),
    /unusable response/,
  );
});

test('a non-numeric limit falls back to the default instead of silently answering no_results', async () => {
  const log = [];
  const rows = Array.from({ length: 10 }, (_, i) => mem(`m${i + 1}`, `note number ${i + 1}`, 0.5));
  const store = stubStore({ 'ten notes': rows }, {});
  const chat = stubChat(
    '{"queries": ["ten notes"]}',
    `All ten: ${rows.map((_, i) => `[${i + 1}]`).join(' ')}`,
    log,
  );
  const result = await answer(store, 'What notes exist?', { chat, limit: 'abc' });
  assert.equal(result.no_results, false);
  assert.equal(result.citations.length, 8); // DEFAULT_LIMIT, not slice(0, 'abc') -> 0
});

test('an oversized limit is clamped to the schema maximum of 20', async () => {
  const log = [];
  const rows = Array.from({ length: 25 }, (_, i) => mem(`m${i + 1}`, `note number ${i + 1}`, 0.5));
  const store = stubStore({ 'many notes': rows }, {});
  const chat = stubChat(
    '{"queries": ["many notes"]}',
    `All: ${rows.map((_, i) => `[${i + 1}]`).join(' ')}`,
    log,
  );
  const result = await answer(store, 'What notes exist?', { chat, limit: 100 });
  assert.equal(result.citations.length, 20); // clamped, not 25
});

test('entity expansion handles the real {entity, memories} shape and cites score-null rows', async () => {
  const log = [];
  const composeSeen = [];
  const chat = async (messages) => {
    const text = messages.map((m) => m.content).join('\n');
    const kind = text.includes('queries') ? 'plan' : 'compose';
    log.push(kind);
    if (kind === 'compose') composeSeen.push(text);
    return kind === 'plan' ? '{"queries": ["nightly topic"]}' : 'First note [1] and the linked memory [2].';
  };
  const store = {
    async recall() { return [mem('m1', 'Nightly Backup Job runs after midnight', 0.6)]; },
    async entity(name) {
      return {
        entity: name,
        memories: [{ id: 'm2', type: 'semantic', content: 'linked memory for the job', importance: 'medium', vault_path: 'vault/m2.md', created_at: '2026-12-01T00:00:00.000Z', score: null }],
      };
    },
  };
  const result = await answer(store, 'What runs after midnight?', { chat });
  assert.equal(result.rounds, 2); // the expansion round ran
  assert.ok(composeSeen[0].includes('id=m2')); // the expanded row reached compose
  assert.equal(result.citations[1].score, null); // entity rows carry no score — honest, not fabricated
});