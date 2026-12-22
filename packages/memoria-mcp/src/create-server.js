import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { answer } from './answer.js';

export function jsonResult(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

export function createMemoriaServer(store, version = '0.5.0') {
  const server = new McpServer({ name: 'memoria', version });

  server.tool(
    'memoria_remember',
    'Store a memory in Memoria after salience gating (SQLite + markdown). Rejects low-value noise unless force or high importance.',
    {
      content: z.string().min(1),
      memory_type: z.enum(['episodic', 'semantic']).optional(),
      importance: z.enum(['low', 'medium', 'high']).optional(),
      force: z.boolean().optional().describe('Bypass salience gate'),
      infer_entities: z
        .boolean()
        .optional()
        .describe(
          'Guess entities from Title Case prose (default true). Set false for bulk or machine-generated documents and supply [[wikilinks]] instead.'
        ),
    },
    async ({
      content,
      memory_type = 'semantic',
      importance = 'medium',
      force = false,
      infer_entities = true,
    }) =>
      jsonResult(
        await store.remember(content, memory_type, importance, force, {
          inferEntities: infer_entities,
        })
      )
  );

  server.tool(
    'memoria_recall',
    'Multi-signal recall: FTS + entity links + vector similarity + recency + importance. Returns top matches only.',
    {
      query: z.string().min(1),
      limit: z.number().int().min(1).max(20).optional(),
      memory_type: z.enum(['episodic', 'semantic']).optional(),
    },
    async ({ query, limit = 8, memory_type }) =>
      jsonResult(await store.recall(query, limit, memory_type ?? null))
  );

  server.tool(
    'memoria_answer',
    'Answer a question end-to-end from memory: plans sub-queries, loops retrieval, and returns a synthesized answer with citations.',
    {
      question: z.string(),
      limit: z.number().int().min(1).max(20).optional(),
    },
    async ({ question, limit }) =>
      jsonResult(await answer(store, question, limit ? { limit } : {}))
  );

  server.tool(
    'memoria_entity',
    'Look up an entity (person, place, topic) and memories linked to it.',
    { name: z.string().min(1) },
    async ({ name }) => jsonResult(store.entity(name))
  );

  server.tool(
    'memoria_status',
    'Index health: memory counts, entity counts, vault and database paths.',
    {},
    async () => jsonResult(store.status())
  );

  server.tool(
    'memoria_graph',
    'Entity-memory graph: nodes (entities + memories) and edges (links + co-occurrence) with optional filtering.',
    {
      category: z
        .string()
        .optional()
        .describe('Filter by category (e.g. Entity, Facts, Episodes, Entities, Daily, Zettels)'),
      type: z.enum(['episodic', 'semantic']).optional().describe('Filter by memory type'),
      query: z.string().optional().describe('Search filter query for memory content'),
      min_weight: z.number().int().min(1).optional().describe('Minimum co-occurrence weight threshold'),
      limit: z.number().int().min(1).max(2000).optional().describe('Max node count (default 500)'),
    },
    async ({ category, type, query, min_weight, limit }) =>
      jsonResult(store.graph({ category, type, query, min_weight, limit }))
  );


  server.tool(
    'memoria_daily',
    'Read a daily note from Memory/Daily/. Defaults to today.',
    {
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    },
    async ({ date }) => jsonResult(store.daily(date ?? null))
  );

  server.tool(
    'memoria_reindex',
    'Scan vault markdown files into SQLite (respects .memoriaignore). Use after human edits.',
    {},
    async () => jsonResult(await store.reindex())
  );

  server.tool(
    'memoria_consolidate',
    'Consolidation job: find duplicates and promote aged episodic memories to semantic.',
    {
      dry_run: z.boolean().optional().describe('Preview actions without applying (default true)'),
      min_age_days: z.number().int().min(1).max(365).optional(),
    },
    async ({ dry_run = true, min_age_days = 7 }) =>
      jsonResult(store.runConsolidate({ dry_run, min_age_days }))
  );

  server.tool(
    'memoria_forget',
    'Delete memories to sanitize the vault: removes the DB row, FTS/vector entries (via triggers), entity links, and the markdown file. Dry-run by default; pass dry_run:false to delete for real.',
    {
      ids: z
        .array(z.string().min(1))
        .min(1)
        .describe('Memory IDs to delete (find them with memoria_recall / memoria_entity)'),
      dry_run: z.boolean().optional().describe('Preview matches without deleting (default true)'),
    },
    async ({ ids, dry_run = true }) => jsonResult(store.forget(ids, { dryRun: dry_run }))
  );

  return server;
}
