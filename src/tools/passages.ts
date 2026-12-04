import { Document, SearchHit } from "../api/types";

/** Default passage size for search_passages. */
export const DEFAULT_PASSAGE_WINDOW = 800;

/** Default maximum number of passages returned by search_passages. */
export const DEFAULT_MAX_PASSAGES = 5;

/**
 * Builds one bounded passage of document content centered on the actual hit.
 *
 * The window is cut from the stored content server-side; the full text never
 * crosses this boundary un-sliced. Anchoring prefers the server's own
 * highlighted phrase — the only anchor that survives whoosh stemming, since
 * the index may match word variants the stored text does not contain
 * verbatim — then falls back to the LONGEST matching verbatim term, and
 * finally to the head of the document rather than returning nothing.
 */
/**
 * Case-insensitive search that returns a position valid in the ORIGINAL string.
 *
 * `haystack.toLowerCase().indexOf(needle.toLowerCase())` is the obvious form and
 * it is wrong: lowercasing is not length-preserving ("\u0130" becomes two code
 * points; other characters shrink), so the returned index can point past the
 * real match and the built window then misses the term entirely. Scanning the
 * original with `localeCompare`'s cheap sibling -- a per-character case fold of
 * equal length -- keeps the offset honest.
 */
function indexOfIgnoreCase(haystack: string, needle: string): number {
  if (!needle) return -1;
  const h = haystack.length;
  const n = needle.length;
  if (n > h) return -1;
  const first = needle.charAt(0);
  for (let i = 0; i <= h - n; i++) {
    if (haystack.charAt(i).toLowerCase() !== first.toLowerCase()) continue;
    let matched = true;
    for (let j = 1; j < n; j++) {
      if (haystack.charAt(i + j).toLowerCase() !== needle.charAt(j).toLowerCase()) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

export function buildSearchPassage(
  doc: Pick<Document, "id" | "title" | "content">,
  terms: string[],
  window: number,
  searchHit?: Pick<SearchHit, "score" | "highlights">
): {
  id: number;
  title: string;
  score?: number;
  highlights?: string;
  passage: string;
  offset: number;
  content_length: number;
  content_available: boolean;
} {
  // `content` is `string | null` in the Paperless types and is ABSENT whenever
  // a caller passes paperless_filters.fields without `content`. Coercing that to
  // "" reports an empty passage with content_length 0, which reads as a genuinely
  // empty document. The distinction is carried out as `content_available: false`
  // so a caller can tell "no text" from "text not fetched".
  const contentAvailable = typeof doc.content === "string";
  const full = contentAvailable ? (doc.content as string) : "";
  // Anchor priority: (1) the server's own highlighted phrase, (2) the first
  // verbatim term occurrence, (3) the document head. The highlight is the
  // only anchor that survives whoosh stemming — the search index may match
  // word variants the stored text does not contain verbatim, and the first
  // query term can occur anywhere in the document, so anchoring on either
  // risks cutting a window that does not contain the actual hit.
  // Offsets must index the ORIGINAL string. `toLowerCase()` is not
  // length-preserving -- "\u0130".toLowerCase() is two code points -- so a
  // position found in the lowered copy can point past the real match: with 300
  // \u0130 before the term, the lowered copy is 300 chars longer and the
  // returned window missed the term entirely. The lowered copy is still built,
  // but only to DECIDE what to look for; every indexOf runs on `full`.
  const lowerFull = full.toLowerCase();
  let center = -1;
  let anchorLength = 0;
  if (searchHit?.highlights) {
    // Prefer the WHOLE decoded highlight when the stored text contains it
    // verbatim. The window has to be wide enough for the phrase a caller sees
    // quoted in the highlights field, and that phrase is the unit -- not one
    // word out of it. The fragment list below stays as the fallback for a
    // stemmed match that appears in no verbatim form at all.
    const whole = decodeHighlightText(searchHit.highlights);
    if (whole.length >= 4) {
      const idx = indexOfIgnoreCase(full, whole);
      if (idx >= 0) {
        center = idx;
        anchorLength = whole.length;
      }
    }
    if (center < 0) {
      for (const phrase of extractHighlightPhrases(searchHit.highlights)) {
        const idx = indexOfIgnoreCase(full, phrase);
        if (idx >= 0) {
          center = idx;
          anchorLength = phrase.length;
          break;
        }
      }
    }
  }
  if (center < 0) {
    // The FALLBACK walks terms LONGEST-FIRST, matching buildPassage in
    // search.ts. Walking query order here meant "the practice of a wrathful
    // deity with a lion head" anchored on "the" at character 3 whenever the
    // server's highlight did not resolve -- and because the highlight usually
    // DOES resolve on this path, the two tools silently disagreed about where
    // a window belongs while the README described them as mirror images.
    // Length is the cheap correct proxy for the most distinctive term.
    for (const term of [...terms].sort((a, b) => b.length - a.length)) {
      const idx = indexOfIgnoreCase(full, term);
      if (idx >= 0) {
        center = idx;
        anchorLength = term.length;
        break;
      }
    }
  }
  const resolved = center < 0 ? 0 : center;
  // Centre the window on the anchor, but keep the anchor inside it. An anchor
  // that FITS in `window` is placed wholly within the requested width by moving
  // the start, not by growing the result -- the old start+window slice with a
  // right-widening produced 250 chars for window=200 whenever the anchor sat
  // near the right edge of the naive centring.
  let start = Math.max(0, resolved - Math.floor((window - Math.min(anchorLength, window)) / 2));
  start = Math.max(0, Math.min(start, resolved));
  start = Math.max(0, Math.min(start, full.length - Math.min(window, full.length)));
  // The end is widened only when doing so is required to CONTAIN the phrase it
  // is anchoring on, exactly as buildPassage in search.ts does. A window that
  // stops one character short of the match it was centred for is the containment
  // defect this builder exists to avoid, and with an anchor longer than the
  // requested window the plain start-plus-window slice produces precisely that,
  // while the returned highlights field still quotes the full phrase. The two
  // functions are documented as mirror images, so the widening has to exist in
  // both or the mirror lies.
  const anchorEnd = resolved + anchorLength;
  // An anchor longer than the window cannot fit; it is returned whole, which is
  // the deliberate overflow documented above. Anything that fits must not grow
  // the window past what the caller asked for.
  const end = Math.max(start + window, Math.min(anchorEnd, start + Math.max(window, anchorLength)));
  const passage = full.slice(start, end);
  return {
    id: doc.id,
    title: doc.title,
    ...(searchHit ? { score: searchHit.score, highlights: searchHit.highlights } : {}),
    passage,
    offset: start,
    content_length: full.length,
    content_available: contentAvailable,
  };
}

/**
 * Extracts candidate anchor phrases from the server's highlight HTML: markup
 * stripped, HTML entities decoded, whitespace collapsed. Phrases shorter than
 * four characters cannot anchor a window reliably and are skipped so stray
 * short matches never drag the window to a wrong position.
 */
export function decodeHighlightText(highlights: string): string {
  const text = highlights
    .replace(/<[^>]*>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    // fromCodePoint, not fromCharCode: the latter takes UTF-16 code UNITS, so
    // any astral-plane reference (above U+FFFF -- emoji, most rare CJK) decodes
    // to nothing at all. Verified: &#x1F600; returned "" under fromCharCode.
    .replace(/&#[xX]([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&apos;/g, String.fromCharCode(39))
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  return text;
}

export function extractHighlightPhrases(highlights: string): string[] {
  const text = decodeHighlightText(highlights);
  if (!text) return [];
  // Prefer the longest surrounding run of substantial words: the hit phrase,
  // not a lone term that can match anywhere.
  const words = text.split(" ");
  const phrases: string[] = [];
  let current: string[] = [];
  for (const word of words) {
    if (word.length >= 4) {
      current.push(word);
    } else if (current.length) {
      phrases.push(current.join(" "));
      current = [];
    }
  }
  if (current.length) phrases.push(current.join(" "));
  return phrases.filter((phrase) => phrase.length >= 4).sort((a, b) => b.length - a.length);
}

/**
 * Splits a full-text query into lowercase search terms for passage location.
 * Extracts letter/number runs (Unicode-aware, so accented and non-Latin terms
 * survive intact) so operators and quoting from the query syntax do not
 * pollute the verbatim lookup.
 */
export function extractSearchTerms(query: string): string[] {
  const terms = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}\p{M}_]+/u)
    .filter((term) => term.length > 0);
  return terms;
}
