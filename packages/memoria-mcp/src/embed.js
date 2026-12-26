import {
  embedDim,
  embedModel,
  embeddingsEnabled,
  embeddingsMode,
  embedUrl,
  embedQueryPrefix,
} from './config.js';

let embedderPromise = null;

const HTTP_TIMEOUT_MS = 15000;

function mockEmbed(text, dim = embedDim()) {
  const vec = new Float32Array(dim);
  const norm = text.toLowerCase();
  for (let i = 0; i < norm.length; i++) {
    vec[i % dim] += norm.charCodeAt(i) / (norm.length * 256);
  }
  let sumSq = 0;
  for (let i = 0; i < dim; i++) sumSq += vec[i] * vec[i];
  const scale = sumSq > 0 ? 1 / Math.sqrt(sumSq) : 1;
  for (let i = 0; i < dim; i++) vec[i] *= scale;
  return vec;
}

async function getEmbedder() {
  if (!embedderPromise) {
    // Lazy-load the native transformer runtime so mock/off modes (and hosts
    // without onnxruntime) can import this module without paying for it.
    const { pipeline, env } = await import('@xenova/transformers');
    // The library caches downloaded models under its own package directory by
    // default — inside the container that is the writable layer, lost on every
    // recreation. MEMORIA_MODEL_CACHE (set by the Dockerfile, mounted as a
    // named volume by docker-compose) moves the cache somewhere persistent so
    // a redeploy does not re-download the model.
    const cacheDir = process.env.MEMORIA_MODEL_CACHE;
    if (cacheDir) env.cacheDir = cacheDir;
    embedderPromise = pipeline('feature-extraction', embedModel());
  }
  return embedderPromise;
}

/** L2-normalize to a unit vector; cosine = 1 - d²/2 requires unit length. */
function l2Normalize(values) {
  const vec = Float32Array.from(values);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) sumSq += vec[i] * vec[i];
  const scale = sumSq > 0 ? 1 / Math.sqrt(sumSq) : 0;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] * scale;
  return out;
}

/**
 * POST to an OpenAI-compatible /v1/embeddings endpoint and return a unit
 * vector. Failures name the endpoint and the fix path — never a bare
 * "fetch failed" decorated with a guessed cause.
 */
async function httpEmbed(url, model, input) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(
      `embedding endpoint unreachable: ${url} (${err.message}); ` +
        'check MEMORIA_EMBED_URL and that the embeddings service is running'
    );
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(
      `embedding endpoint ${url} returned HTTP ${res.status}: ${detail.slice(0, 200)}`
    );
  }
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error(`embedding endpoint ${url} returned a non-JSON response`);
  }
  const vec = body?.data?.[0]?.embedding;
  if (!Array.isArray(vec) || vec.length === 0 || !vec.every((v) => Number.isFinite(v))) {
    throw new Error(
      `embedding endpoint ${url} returned an unusable vector ` +
        '(expected data[0].embedding to be a non-empty array of finite numbers)'
    );
  }
  return l2Normalize(vec);
}

export function vectorToBlob(vec) {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

/**
 * Embed text. Pass { query: true } for the search-query side (HTTP mode adds
 * the Qwen3 instruction prefix); stored documents embed raw. Returns null
 * when embeddings are disabled.
 */
export async function embedText(text, { query = false } = {}) {
  if (!embeddingsEnabled()) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  // Explicit mock mode wins over a configured URL: it is the test escape hatch.
  if (embeddingsMode() === 'mock') return mockEmbed(trimmed);

  const url = embedUrl();
  if (url) {
    const input = query ? `${embedQueryPrefix()}${trimmed}` : trimmed;
    return httpEmbed(url, embedModel(), input);
  }

  const embedder = await getEmbedder();
  const out = await embedder(trimmed, { pooling: 'mean', normalize: true });
  return out.data;
}