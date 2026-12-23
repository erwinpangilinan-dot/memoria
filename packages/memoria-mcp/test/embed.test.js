import assert from 'node:assert/strict';
import { test } from 'node:test';

const { embedText } = await import('../src/embed.js');
const { embedQueryPrefix } = await import('../src/config.js');

const URL = 'http://embed.test/v1/embeddings';
const MODEL = 'qwen3-embedding-0.6b';

/** Set/clear env keys for one test, restoring the prior state afterwards. */
function envTxn(overrides) {
  const saved = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** Replace globalThis.fetch, record calls; restore() puts the real one back. */
function stubFetch(handler) {
  const saved = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body), headers: opts.headers });
    return handler(url);
  };
  return { calls, restore: () => { globalThis.fetch = saved; } };
}

const httpMode = { MEMORIA_EMBED_URL: URL, MEMORIA_EMBED_MODEL: MODEL };

function okResponse(embedding) {
  return { ok: true, status: 200, json: async () => ({ data: [{ embedding }] }), text: async () => '' };
}

test('embedText POSTs {model, input} to the configured endpoint', async () => {
  const restoreEnv = envTxn(httpMode);
  const stub = stubFetch(() => okResponse([1, 0]));
  try {
    await embedText('  hello world  ');
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].url, URL);
    assert.deepEqual(stub.calls[0].body, { model: MODEL, input: 'hello world' }, 'input is trimmed');
    assert.equal(stub.calls[0].headers['Content-Type'], 'application/json');
  } finally {
    stub.restore();
    restoreEnv();
  }
});

test('returned vectors are L2-normalized (cosine = 1 - d²/2 requires unit length)', async () => {
  const restoreEnv = envTxn(httpMode);
  const stub = stubFetch(() => okResponse([3, 4]));
  try {
    const vec = await embedText('hello');
    assert.equal(vec.length, 2);
    assert.ok(Math.abs(vec[0] - 0.6) < 1e-6);
    assert.ok(Math.abs(vec[1] - 0.8) < 1e-6);
    const sumSq = vec[0] ** 2 + vec[1] ** 2;
    assert.ok(Math.abs(sumSq - 1) < 1e-6, 'unit length');
  } finally {
    stub.restore();
    restoreEnv();
  }
});

test('the Qwen3 instruction prefix applies to queries only; documents embed raw', async () => {
  const restoreEnv = envTxn(httpMode);
  const stub = stubFetch(() => okResponse([1, 0]));
  try {
    await embedText('router config changed');
    await embedText('router config changed', { query: true });
    const [docInput, queryInput] = stub.calls.map((c) => c.body.input);
    assert.equal(docInput, 'router config changed', 'stored documents embed raw');
    assert.equal(queryInput, `${embedQueryPrefix()}router config changed`);
    assert.ok(queryInput.startsWith('Instruct:'), 'default prefix is the Qwen3 instruct form');
    assert.ok(queryInput.includes('\nQuery: '));
  } finally {
    stub.restore();
    restoreEnv();
  }
});

test('MEMORIA_EMBED_QUERY_PREFIX overrides the prefix; an empty string disables it', async () => {
  const restoreEnv = envTxn({ ...httpMode, MEMORIA_EMBED_QUERY_PREFIX: 'Find related facts:\n' });
  const stub = stubFetch(() => okResponse([1, 0]));
  try {
    await embedText('x', { query: true });
    assert.equal(stub.calls[0].body.input, 'Find related facts:\nx');

    process.env.MEMORIA_EMBED_QUERY_PREFIX = '';
    await embedText('x', { query: true });
    assert.equal(stub.calls[1].body.input, 'x', 'empty override disables the prefix');
  } finally {
    stub.restore();
    restoreEnv();
  }
});

test('an HTTP error names the endpoint and status (honest error surface)', async () => {
  const restoreEnv = envTxn(httpMode);
  const stub = stubFetch(() => ({ ok: false, status: 401, text: async () => 'invalid api key' }));
  try {
    await assert.rejects(
      embedText('hello'),
      (err) => err.message.includes(URL) && err.message.includes('401')
    );
  } finally {
    stub.restore();
    restoreEnv();
  }
});

test('an unreachable endpoint error names the URL and the MEMORIA_EMBED_URL fix path', async () => {
  const restoreEnv = envTxn(httpMode);
  const saved = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('connect ECONNREFUSED 192.168.1.97:8082');
  };
  try {
    await assert.rejects(
      embedText('hello'),
      (err) =>
        err.message.includes(URL) &&
        err.message.includes('MEMORIA_EMBED_URL') &&
        !err.message.includes('fetch failed')
    );
  } finally {
    globalThis.fetch = saved;
    restoreEnv();
  }
});

test('a 200 with an unusable vector is flagged, not accepted', async () => {
  const restoreEnv = envTxn(httpMode);
  const saved = globalThis.fetch;
  try {
    const badPayloads = [
      { data: [] },
      { data: [{ embedding: [] }] },
      { data: [{ embedding: [1, Number.NaN] }] },
      { nope: true },
    ];
    for (const payload of badPayloads) {
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => payload,
        text: async () => '',
      });
      await assert.rejects(embedText('hello'), /unusable vector/);
    }
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json');
      },
      text: async () => '',
    });
    await assert.rejects(embedText('hello'), /non-JSON/);
  } finally {
    globalThis.fetch = saved;
    restoreEnv();
  }
});

test('mock mode wins over a configured URL (the test escape hatch)', async () => {
  const restoreEnv = envTxn({ ...httpMode, MEMORIA_EMBEDDINGS: 'mock' });
  const saved = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => {
    called++;
    throw new Error('must not be called');
  };
  try {
    const vec = await embedText('hello');
    assert.ok(vec instanceof Float32Array);
    assert.equal(vec.length, 384, 'mock uses the default dimension');
    assert.equal(called, 0, 'mock mode never touches the network');
  } finally {
    globalThis.fetch = saved;
    restoreEnv();
  }
});

test('embeddings off returns null without touching the network', async () => {
  const restoreEnv = envTxn({ ...httpMode, MEMORIA_EMBEDDINGS: 'off' });
  const saved = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => {
    called++;
    throw new Error('must not be called');
  };
  try {
    assert.equal(await embedText('hello'), null, 'off mode disables embeddings');
    assert.equal(called, 0);
  } finally {
    globalThis.fetch = saved;
    restoreEnv();
  }
});

test('blank text is not embedded', async () => {
  const restoreEnv = envTxn(httpMode);
  const saved = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => {
    called++;
    throw new Error('must not be called');
  };
  try {
    assert.equal(await embedText('   '), null);
    assert.equal(await embedText(''), null);
    assert.equal(called, 0);
  } finally {
    globalThis.fetch = saved;
    restoreEnv();
  }
});