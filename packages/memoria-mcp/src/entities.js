const WIKILINK_RE = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;
const MENTION_RE = /@([a-zA-Z0-9_-]+)/g;
const SIGNAL_RE =
  /\b(birthday|anniversary|allergic|allergy|prefers|favorite|favourite|never forget|important|deadline)\b/i;
// Title Case runs are matched per line with [ \t]+ rather than \s+: \s+ crosses
// newlines, so a heading followed by a paragraph ("Purpose\nThis ...") was being
// glued into a single bogus entity.
const TITLE_CASE_RE = /\b([A-Z][a-z]+(?:[ \t]+[A-Z][a-z]+)+)\b/g;
const HEADING_RE = /^\s{0,3}#{1,6}\s/;
const FENCE_RE = /^\s{0,3}(```|~~~)/;

// A longer run of capitalized words is nearly always a Title Case heading or a
// sentence, not a name.
const MAX_INFERRED_WORDS = 4;

// Function words and imperative verbs that show up capitalized at the start of a
// sentence, heading, or list item. Trimmed from the edges of an inferred phrase.
const STOPWORDS = new Set([
  'a', 'an', 'the', 'this', 'that', 'these', 'those', 'it', 'its',
  'and', 'or', 'but', 'if', 'when', 'then', 'than', 'while', 'once',
  'for', 'from', 'with', 'without', 'into', 'onto', 'to', 'of', 'on', 'in', 'at', 'by', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'do', 'does', 'did', 'has', 'have', 'had',
  'can', 'could', 'may', 'might', 'must', 'shall', 'should', 'will', 'would',
  'no', 'not', 'only', 'also', 'all', 'any', 'each', 'every', 'both', 'same',
  'you', 'your', 'we', 'our', 'us', 'they', 'their', 'he', 'she', 'his', 'her',
  'here', 'there', 'above', 'below', 'after', 'before', 'during', 'next', 'first', 'following',
  'add', 'added', 'check', 'checks', 'confirm', 'ensure', 'verify', 'validate',
  'run', 'runs', 'start', 'stop', 'set', 'get', 'make', 'see', 'note', 'notes',
  'use', 'used', 'using', 'please', 'required', 'optional', 'example', 'examples',
  'purpose', 'summary', 'overview', 'step', 'steps', 'triggers', 'entities',
]);

export function normalizeEntity(name) {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Trim grammar off the edges of a Title Case run and reject it if what is left
 * no longer looks like a multi-word name.
 */
function refineInferred(phrase) {
  const words = phrase.split(/[ \t]+/);
  if (words.length > MAX_INFERRED_WORDS) return null;
  while (words.length && STOPWORDS.has(words[0].toLowerCase())) words.shift();
  while (words.length && STOPWORDS.has(words[words.length - 1].toLowerCase())) words.pop();
  return words.length >= 2 ? words.join(' ') : null;
}

/**
 * Lines that carry structure rather than prose. Title Case headings are the
 * single biggest source of junk entities in technical documents.
 */
function proseLines(content) {
  const lines = [];
  let inFence = false;
  for (const line of content.split(/\r?\n/)) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || HEADING_RE.test(line)) continue;
    lines.push(line);
  }
  return lines;
}

/**
 * Explicit `[[wikilinks]]` and `@mentions` are always authoritative. Title Case
 * inference is a lossy fallback for unstructured notes; callers writing bulk
 * machine-generated documents should pass `inferTitleCase: false` and supply
 * their own wikilinks.
 */
export function extractEntities(content, { inferTitleCase = true } = {}) {
  const found = new Set();
  for (const m of content.matchAll(WIKILINK_RE)) {
    found.add(normalizeEntity(m[1]));
  }
  for (const m of content.matchAll(MENTION_RE)) {
    found.add(normalizeEntity(m[1]));
  }
  if (inferTitleCase) {
    for (const line of proseLines(content)) {
      for (const m of line.matchAll(TITLE_CASE_RE)) {
        const refined = refineInferred(m[1]);
        if (refined) found.add(normalizeEntity(refined));
      }
    }
  }
  return [...found].filter(Boolean);
}

export function hasSalienceSignals(content) {
  return SIGNAL_RE.test(content);
}
