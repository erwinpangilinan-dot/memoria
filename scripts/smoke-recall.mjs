// Deploy smoke test: speak MCP streamable-HTTP to the live memoria service
// and check the recall gate end-to-end (negatives empty, positives hit).
const BASE = process.env.MEMORIA_URL || 'http://192.168.1.191:8765/mcp';
// Set once the service enforces Bearer auth (MEMORIA_HTTP_TOKEN in the VM .env,
// passed through by docker-compose). Empty = open API, no header sent.
const TOKEN = process.env.MEMORIA_HTTP_TOKEN || '';

// A hung endpoint (accepts the connection, never responds) must not hang the
// whole run: bound each call so initialize()'s retry budget can fire and the
// script fails honestly instead of blocking the concurrency queue until the
// job timeout. Same pattern as src/embed.js's httpEmbed.
const CALL_TIMEOUT_MS = Number(process.env.MEMORIA_SMOKE_CALL_TIMEOUT_MS || 10_000);

async function rpc(payload, sessionId) {
  const res = await fetch(BASE, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const sid = res.headers.get('Mcp-Session-Id') || sessionId;
  const text = await res.text();
  const dataLines = text
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  const json = dataLines.length ? JSON.parse(dataLines[dataLines.length - 1]) : JSON.parse(text || '{}');
  return { json, sessionId: sid };
}

const INIT_RETRY_MS = Number(process.env.MEMORIA_SMOKE_INIT_RETRY_MS || 60_000);

async function initialize() {
  const payload = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'deploy-smoke', version: '1.0' } },
  };
  const deadline = Date.now() + INIT_RETRY_MS;
  for (;;) {
    try {
      const init = await rpc(payload);
      if (init.json.error) {
        console.error('initialize failed:', JSON.stringify(init.json.error));
        process.exit(1);
      }
      return init;
    } catch (err) {
      if (Date.now() >= deadline) {
        console.error(`MCP endpoint not reachable after ${INIT_RETRY_MS / 1000}s: ${err.message}`);
        process.exit(1);
      }
      await new Promise((r) => setTimeout(r, 3_000));
    }
  }
}

const init = await initialize();
let sid = init.sessionId;
await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid).catch(() => {});

const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, sid);
const tools = list.json.result?.tools || [];
console.log('tools:', tools.map((t) => t.name).join(', '));
const recallTool = tools.find((t) => /recall/i.test(t.name));
if (!recallTool) {
  console.error('no recall tool found');
  process.exit(1);
}
console.log('recall schema:', JSON.stringify(recallTool.inputSchema?.properties || {}));

const cases = [
  { q: 'python list comprehension syntax', want: 'empty' },
  { q: 'kubernetes cluster autoscaling on AWS EKS', want: 'empty' },
  { q: 'clear vDU application workloads before wiping a subcloud', want: 'Clear vDU application workloads' },
  { q: "precheck failed because the gnblist variable is undefined in ansible", want: "variable 'gnblist' is undefined" },
];

let fails = 0;
for (const c of cases) {
  const call = await rpc(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: recallTool.name, arguments: { query: c.q, limit: 3 } } },
    sid
  );
  const content = (call.json.result?.content || []).map((x) => x.text ?? '').join('\n');
  let hits = 0;
  try {
    const parsed = JSON.parse(content);
    hits = Array.isArray(parsed) ? parsed.length : (parsed.results || parsed.memories || []).length;
  } catch {
    hits = content.trim() && !/no results|empty|\[\s*\]/i.test(content) ? 1 : 0;
  }
  const ok = c.want === 'empty' ? hits === 0 : content.includes(c.want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  "${c.q}" -> ${hits} hit(s) ${content.slice(0, 80).replace(/\n/g, ' ')}`);
  if (!ok) fails++;
}
console.log(fails === 0 ? 'SMOKE OK' : `SMOKE FAILED (${fails})`);
process.exit(fails === 0 ? 0 : 1);
