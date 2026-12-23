import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(__dirname, '..', '..', '..');

export const EMBED_DIM = 384;

export function vaultPath() {
  return (
    process.env.MEMORIA_VAULT_PATH ||
    process.env.BRAIN_VAULT_PATH ||
    join(ROOT, 'vault')
  );
}

export function dbPath() {
  const vault = vaultPath();
  return (
    process.env.MEMORIA_DB_PATH ||
    process.env.BRAIN_DB_PATH ||
    join(vault, '.memoria', 'index.db')
  );
}

export function httpHost() {
  return process.env.MEMORIA_HTTP_HOST || '127.0.0.1';
}

export function httpPort() {
  return Number(process.env.MEMORIA_HTTP_PORT || 8765);
}

export function httpToken() {
  return process.env.MEMORIA_HTTP_TOKEN || null;
}

/** auto | mock | off — mock = deterministic vectors for tests, no model download */
export function embeddingsMode() {
  return (process.env.MEMORIA_EMBEDDINGS || 'auto').toLowerCase();
}

export function embeddingsEnabled() {
  return embeddingsMode() !== 'off';
}

export function embedModel() {
  return process.env.MEMORIA_EMBED_MODEL || 'Xenova/all-MiniLM-L6-v2';
}

/**
 * Embedding vector dimension. 384 (all-MiniLM-L6-v2) is the local-Xenova
 * fallback; the Strata qwen3-embedding-0.6b endpoint serves 1024 and is
 * selected with MEMORIA_EMBED_DIM.
 */
export function embedDim() {
  const parsed = Number(process.env.MEMORIA_EMBED_DIM);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : EMBED_DIM;
}

/**
 * OpenAI-compatible embeddings endpoint (e.g. Strata's
 * http://192.168.1.97:8082/v1/embeddings). When set, embeddings go through
 * HTTP instead of the local Xenova runtime.
 */
export function embedUrl() {
  return process.env.MEMORIA_EMBED_URL || null;
}

const DEFAULT_QUERY_PREFIX =
  'Instruct: Given a search query, retrieve relevant memories\nQuery: ';

/**
 * Qwen3-Embedding is instruction-aware: the search-query side is prefixed
 * with "Instruct: <task>\nQuery: " while stored documents embed raw.
 * Override with MEMORIA_EMBED_QUERY_PREFIX; an empty string disables it.
 */
export function embedQueryPrefix() {
  return process.env.MEMORIA_EMBED_QUERY_PREFIX ?? DEFAULT_QUERY_PREFIX;
}

/**
 * Cosine similarity at/above which a remembered memory is treated as a
 * near-duplicate of an existing one and rolled up instead of inserted.
 * Tunable because the right cutoff depends on the embedding model; 0.92 is a
 * conservative start for all-MiniLM-L6-v2 (catches rephrased / same-event
 * telemetry without over-merging distinct facts).
 */
export function nearDupSim() {
  const raw = process.env.MEMORIA_NEAR_DUP_SIM;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : 0.92;
}

export function llmBaseUrl() {
  return process.env.MEMORIA_LLM_BASE_URL || 'http://192.168.1.97:8081/v1';
}

export function llmModel() {
  return process.env.MEMORIA_LLM_MODEL || 'qwen4-35b-a3b-iq4';
}

export function llmApiKey() {
  return process.env.MEMORIA_LLM_API_KEY || null;
}
