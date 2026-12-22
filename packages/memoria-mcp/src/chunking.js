/**
 * Chunk splitting for oversized memories.
 *
 * Retrieval treats one memory as one unit: one FTS row, one mean-pooled
 * vector. all-MiniLM-L6-v2 was trained with a 256-token window, so facts
 * sitting deep inside a multi-kilobyte memory are effectively invisible to
 * vector search, and a chunk that mixes topics blurs whatever signal survives
 * (board task d1342780: the golden-eval failures traced to ambiguous chunks
 * such as the 6KB HPE MOP "Preparation" section). splitMemoryContent re-cuts
 * oversized memories along their own structure — MOP section headings first,
 * then paragraphs, then sentences, and finally a hard slice — so each chunk
 * is one topic that fits the embedding window.
 *
 * Fenced code blocks are atomic: a command example is never cut in half, even
 * when that means one chunk exceeds the cap.
 */

export const CHUNK_MAX_CHARS = 1500;

const FENCE_RE = /^\s{0,3}(```|~~~)/;
const HEADING_RE = /^\s{0,3}#{2,4}\s+/;
const MOP_HEADER_RE = /^\[MOP\]/;
// Slack for the " (part i/N)" marker injected into the [MOP] header line.
const MARKER_SLACK = 12;

export function needsChunking(content, maxChars = CHUNK_MAX_CHARS) {
  return String(content ?? '').length > maxChars;
}

export function splitMemoryContent(content, { maxChars = CHUNK_MAX_CHARS } = {}) {
  const text = String(content ?? '');
  if (!needsChunking(text, maxChars)) return [text];

  // MOP documents carry a provenance header (the [MOP] line plus Triggers and
  // Entities) that every chunk repeats; the [MOP] line gains "(part i/N)".
  let headerLines = null;
  let body = text;
  const lines = text.split('\n');
  if (MOP_HEADER_RE.test(lines[0] ?? '')) {
    let end = lines.findIndex((line, i) => i > 0 && line.trim() === '');
    if (end === -1) end = lines.length;
    headerLines = lines.slice(0, end);
    body = lines.slice(end + 1).join('\n');
    if (!body.trim()) return [text]; // header-only document: nothing to cut
  }

  const overhead = headerLines ? headerLines.join('\n').length + 2 + MARKER_SLACK : 0;
  const budget = Math.max(200, maxChars - overhead);
  const chunks = packSegments(body, budget);
  if (!chunks.length) return [text];

  if (!headerLines) return chunks;
  return chunks.map((chunk, i) => {
    const marked =
      `${headerLines[0]} (${i + 1}/${chunks.length})\n` + headerLines.slice(1).join('\n');
    return `${marked}\n\n${chunk}`;
  });
}

/**
 * Cut the body into chunks along its heading structure: one heading segment
 * per chunk (chunks never mix two sections), and oversized segments broken
 * down internally by splitOversized (paragraph → sentence → hard slice).
 */
function packSegments(body, budget) {
  const chunks = [];
  for (const segment of headingSegments(body)) {
    if (segment.length <= budget) {
      chunks.push(segment);
    } else {
      chunks.push(...splitOversized(segment, budget));
    }
  }
  return chunks;
}

/** Split at ##/###/#### heading lines outside fenced code blocks. */
function headingSegments(text) {
  const segments = [[]];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (FENCE_RE.test(line)) inFence = !inFence;
    const startsSegment =
      !inFence && HEADING_RE.test(line) && segments.at(-1).some((l) => l.trim() !== '');
    if (startsSegment) segments.push([line]);
    else segments.at(-1).push(line);
  }
  return segments.map((s) => s.join('\n')).filter((s) => s.trim() !== '');
}

/** Break one oversized block into fence-aware paragraph units, then pack. */
function splitOversized(text, budget) {
  const units = blockUnits(text);
  const out = [];
  let current = null;
  for (const unit of units) {
    if (unit.atomic) {
      // A fence larger than the budget stays whole even over the cap.
      if (unit.text.length > budget) {
        if (current != null) {
          out.push(current);
          current = null;
        }
        out.push(unit.text);
        continue;
      }
      if (current != null && current.length + 2 + unit.text.length <= budget) {
        current += '\n\n' + unit.text;
        continue;
      }
      if (current != null) out.push(current);
      current = unit.text;
      continue;
    }
    if (unit.text.length > budget) {
      if (current != null) {
        out.push(current);
        current = null;
      }
      for (const piece of splitLongText(unit.text, budget)) out.push(piece);
      continue;
    }
    if (current != null && current.length + 2 + unit.text.length <= budget) {
      current += '\n\n' + unit.text;
    } else {
      if (current != null) out.push(current);
      current = unit.text;
    }
  }
  if (current != null) out.push(current);
  return out;
}

/** Split text into atomic fence blocks and whole paragraphs (blank-line separated). */
function blockUnits(text) {
  const units = [];
  let buffer = [];
  let fence = null;
  let inFence = false;
  const flushBuffer = () => {
    for (const paragraph of buffer.join('\n').split(/\n[ \t]*\n/)) {
      if (paragraph.trim()) units.push({ text: paragraph, atomic: false });
    }
    buffer = [];
  };
  for (const line of text.split('\n')) {
    if (FENCE_RE.test(line)) {
      if (!inFence) {
        flushBuffer();
        inFence = true;
        fence = [line];
      } else {
        fence.push(line);
        units.push({ text: fence.join('\n'), atomic: true });
        fence = null;
        inFence = false;
      }
      continue;
    }
    if (inFence) fence.push(line);
    else buffer.push(line);
  }
  if (fence) units.push({ text: fence.join('\n'), atomic: true }); // unclosed fence: keep whole
  flushBuffer();
  return units;
}

/** Sentence-pack a paragraph; hard-slice any sentence that still exceeds the budget. */
function splitLongText(text, budget) {
  const out = [];
  let current = null;
  for (const sentence of text.split(/(?<=[.!?])\s+(?=\S)/)) {
    if (sentence.length > budget) {
      if (current != null) {
        out.push(current);
        current = null;
      }
      for (let i = 0; i < sentence.length; i += budget) out.push(sentence.slice(i, i + budget));
      continue;
    }
    if (current != null && current.length + 1 + sentence.length <= budget) {
      current += ' ' + sentence;
    } else {
      if (current != null) out.push(current);
      current = sentence;
    }
  }
  if (current != null) out.push(current);
  return out;
}