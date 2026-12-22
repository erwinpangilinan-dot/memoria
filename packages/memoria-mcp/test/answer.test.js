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

test('a failing chat call surfaces an honest error naming the endpoint', async () => {
  const store = stubStore({}, {});
  const downChat = async () => { throw new Error('fetch failed'); };
  await assert.rejects(answer(store, 'anything'), /192\.168\.1\.97/);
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

test('chatCompletion names the endpoint on a bad HTTP status', async () => {
  const fetchImpl = async () => ({ ok: false, status: 404 });
  await assert.rejects(
    chatCompletion([{ role: 'user', content: 'ping' }], { fetchImpl }),
    /192\.168\.1\.97/,
  );
});