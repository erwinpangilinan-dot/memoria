# Second Brain / Memoria

Human-like selective memory for AI agents: **Memoria** (local markdown vault you browse and edit) + SQLite index, exposed to agents via MCP.

**Repository:** https://github.com/erwinpangilinan-dot/memoria

## Terminology

| Term | What it is |
|------|------------|
| **Memoria** | Your human-facing second brain — markdown notes, wikilinks, daily log, graph |
| **memoria MCP** | Agent interface — `memoria_remember`, `memoria_recall`, `memoria_status` |
| **`vault/`** | Memoria storage on disk |

## Quick start

```bash
npm install --prefix packages/memoria-mcp
npm run check --prefix packages/memoria-mcp
```

## Environment

| Variable | Default |
|----------|---------|
| `MEMORIA_VAULT_PATH` | `<repo>/vault` |
| `MEMORIA_DB_PATH` | `<vault>/.memoria/index.db` |
| `MEMORIA_HTTP_HOST` | `127.0.0.1` |
| `MEMORIA_HTTP_PORT` | `8765` |
| `MEMORIA_HTTP_TOKEN` | unset (optional Bearer auth) |
| `MEMORIA_MODEL_CACHE` | library default; the Docker image sets `/app/.model-cache` (persistent volume) |

(`BRAIN_*` env vars still work as aliases.)

## Always-on HTTP service

Run Memoria as a background service (survives reboot with systemd):

```bash
chmod +x scripts/install-memoria-service.sh packages/memoria-mcp/run-http.sh
./scripts/install-memoria-service.sh
```

Health check: `curl http://127.0.0.1:8765/health`

Point Cursor at the running service (instead of spawning stdio):

```json
{
  "mcpServers": {
    "memoria": {
      "url": "http://127.0.0.1:8765/mcp"
    }
  }
}
```

Optional auth: set `MEMORIA_HTTP_TOKEN` in the service environment and add `"headers": { "Authorization": "Bearer YOUR_TOKEN" }` in MCP config.

Manual start (no systemd): `bash packages/memoria-mcp/run-http.sh`

## Agent setup (Cursor + Claude Code)

### Cursor

Copy the example and install deps:

```bash
cp .cursor/mcp.json.example .cursor/mcp.json   # or merge memoria entry
npm install --prefix packages/memoria-mcp
```

Restart Cursor after editing `.cursor/mcp.json`.

### Claude Code

`.mcp.json` at the repo root registers the `memoria` MCP server (project scope, team-shared). Install deps, start a new session, and approve the server when prompted.

```bash
npm install --prefix packages/memoria-mcp
```

Project instructions for Claude Code: `CLAUDE.md`. Agent skill: `.cursor/skills/memoria/SKILL.md`.

### Verify Phase 3

```bash
node scripts/check-phase3.js
npm run check --prefix packages/memoria-mcp
```

### Verify Phase 4

```bash
node scripts/check-phase4.js
npm run check --prefix packages/memoria-mcp
cp vault/.memoriaignore.example vault/.memoriaignore   # optional
```

## Tools

| Tool | Purpose |
|------|---------|
| `memoria_remember` | Store with salience gate (+ markdown file) |
| `memoria_recall` | Multi-signal search (FTS + entities + recency) |
| `memoria_entity` | Lookup entity and linked memories |
| `memoria_status` | Counts, entities, vault/db paths |
| `memoria_graph` | Entity-memory graph (nodes + edges) |
| `memoria_daily` | Read today's daily note (`Memory/Daily/`) |
| `memoria_reindex` | Sync vault markdown → SQLite (`.memoriaignore`) |
| `memoria_consolidate` | Dedupe + promote aged episodic → semantic |
| `memoria_forget` | Delete memories to sanitize the vault (dry-run by default) |

## Memoria layout (`vault/`)

```
vault/
├── Episodes/     # time-bound (keys location, today's events)
├── Facts/        # durable facts (birthdays, preferences)
├── Entities/     # stub page per entity, with backlinks
└── Memory/Daily/
```

One memory is one file. The filename is a slug of the content plus a short id
suffix, because the slug alone truncates and collides for memories that share a
prefix (every chunk of one ingested document, for example).

### Entities

`[[Wikilinks]]` and `@mentions` are authoritative. Without them the server falls
back to guessing entities from runs of Title Case words, which is lossy on
technical documents: headings and sentence openers look exactly like names. Pass
`infer_entities: false` when storing bulk or machine-generated text and name the
entities yourself.

Entity pages all live in `Entities/`. The server does not try to tell a person
from a system or a place, so it does not sort them into `People/` and `Projects/`
the way earlier versions did.

### Repairing an older vault

`scripts/reconcile-vault.mjs` rebuilds the entity index and the markdown files
from the SQLite index using the current rules. It reports by default and only
writes with `--apply`:

```bash
node scripts/reconcile-vault.mjs                                    # report
node scripts/reconcile-vault.mjs --keep "wind river,red hat" --apply
```

`--keep` protects established entity names that the stricter rules would drop
from documents already stored. Run `memoria_reindex` first if the vault has hand
edits that are not indexed yet, since the index is treated as the source of truth.

## Environment

| Variable | Default |
|----------|---------|
| `MEMORIA_VAULT_PATH` | `<repo>/vault` |
| `MEMORIA_DB_PATH` | `<vault>/.memoria/index.db` |
| `MEMORIA_HTTP_HOST` | `127.0.0.1` |
| `MEMORIA_HTTP_PORT` | `8765` |
| `MEMORIA_HTTP_TOKEN` | unset (optional Bearer auth) |
| `MEMORIA_MODEL_CACHE` | library default; the Docker image sets `/app/.model-cache` (persistent volume) |

(`BRAIN_*` env vars still work as aliases.)

## Roadmap

- [x] Phase 1: MCP skeleton (remember / recall / status)
- [x] Phase 2: Salience gate, entities, multi-signal recall
- [x] Phase 3: memoria skill + Claude Code config
- [x] Phase 4: Memoria UX (wikilinks, daily notes, `.memoriaignore`, conversation hooks) + consolidation job

Track progress: [Mission Control — Memory Project](http://10.10.50.6/)

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — CLS-inspired design (episodic + semantic + consolidation).
