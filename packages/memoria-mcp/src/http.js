#!/usr/bin/env node

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createMemoriaServer } from './create-server.js';
import { answer } from './answer.js';
import { dbPath, httpHost, httpPort, httpToken, vaultPath } from './config.js';
import { MemoryStore } from './store.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const VERSION = '0.5.0';
const store = new MemoryStore(dbPath(), vaultPath());
/** @type {Map<string, { transport: StreamableHTTPServerTransport, mcp: ReturnType<typeof createMemoriaServer> }>} */
const sessions = new Map();

async function createSession() {
  let sessionId = null;
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => {
      sessionId = id;
      sessions.set(id, { transport, mcp });
    },
    onsessionclosed: async (id) => {
      const session = sessions.get(id);
      sessions.delete(id);
      await session?.mcp.close().catch(() => {});
    },
  });
  const mcp = createMemoriaServer(store, VERSION);
  await mcp.connect(transport);
  return { transport, mcp, getSessionId: () => sessionId };
}

function authorized(req) {
  const token = httpToken();
  if (!token) return true;
  const header = req.headers.authorization || '';
  return header === `Bearer ${token}`;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return undefined;
  return JSON.parse(raw);
}

function isInitializeBody(body) {
  const messages = Array.isArray(body) ? body : body ? [body] : [];
  return messages.some((m) => m?.method === 'initialize');
}

async function resolveTransport(req, body) {
  const sessionId = req.headers['mcp-session-id'];
  if (sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return null;
    return session.transport;
  }
  if (req.method === 'POST' && isInitializeBody(body)) {
    const session = await createSession();
    return session.transport;
  }
  return null;
}

const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        service: 'memoria',
        version: VERSION,
        sessions: sessions.size,
        ...store.status(),
      })
    );
    return;
  }

  if (url.pathname === '/recall') {
    if (!authorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const q = url.searchParams.get('q');
    if (!q) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'query parameter q is required' }));
      return;
    }
    const limit = Number(url.searchParams.get('limit')) || 8;
    const type = url.searchParams.get('type') || null;
    try {
      const results = await store.recall(q, limit, type);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(results));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // POST /answer — agentic RAG answer (plan → retrieve → cited compose)
  if (url.pathname === '/answer' && req.method === 'POST') {
    if (!authorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    try {
      const body = await readBody(req);
      if (typeof body?.question !== 'string' || body.question.trim() === '') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'question is required' }));
        return;
      }
      const result = await answer(store, body.question, body.limit ? { limit: body.limit } : {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (url.pathname === '/remember') {
    if (!authorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    try {
      const body = await readBody(req);
      if (!body?.content) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'content is required' }));
        return;
      }
      const result = await store.remember(
        body.content,
        body.memory_type || 'semantic',
        body.importance || 'medium',
        body.force || false,
        { inferEntities: body.infer_entities !== false }
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (url.pathname === '/graph') {
    if (!authorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    try {
      const category = url.searchParams.get('category') || undefined;
      const type = url.searchParams.get('type') || undefined;
      const query = url.searchParams.get('query') || undefined;
      const start_date = url.searchParams.get('start_date') || undefined;
      const end_date = url.searchParams.get('end_date') || undefined;
      const min_weight = Number(url.searchParams.get('min_weight')) || 1;
      const limit = Number(url.searchParams.get('limit')) || 500;
      const result = store.graph({ category, type, query, start_date, end_date, min_weight, limit });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }


  if (url.pathname !== '/mcp') {
    res.writeHead(404).end();
    return;
  }

  if (!authorized(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }

  const body = req.method === 'POST' ? await readBody(req) : undefined;
  const transport = await resolveTransport(req, body);
  if (!transport) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unknown or expired session; send initialize without mcp-session-id' }));
    return;
  }
  await transport.handleRequest(req, res, body);
});

const host = httpHost();
const port = httpPort();
httpServer.listen(port, host, () => {
  console.log(`memoria http: http://${host}:${port}/mcp (health: /health)`);
});
