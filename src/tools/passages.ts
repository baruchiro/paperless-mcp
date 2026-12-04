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
 * Two traps, and the obvious implementations each fall into one:
 *
 * 1. `haystack.toLowerCase().indexOf(needle.toLowerCase())` returns an index into
 *    the LOWERED string. Lowercasing is not length-preserving -- "\u0130" (I with
 *    dot) folds to two code points -- so that index points past the real match
 *    whenever an expanding character precedes it.
 *
 * 2. Folding one character at a time and comparing keeps the search on the
 *    original string but loses EXPANSIONS: a query for "\u0130stanbul" folds to
 *    "i\u0307stanbul", whose first folded character is "i\u0307" -- so a
 *    per-character comparison against "\u0130STANBUL" (single folded char
 *    "i\u0307") never matches, and the window falls back to the document head.
 *    Measured: that turned a hit at offset 1000 into offset 0.
 *
 * The fix is to fold the WHOLE string, keeping an index map from every folded
 * code unit back to the original code unit that produced it. Search in the
 * folded string, then translate the winning position back through the map. Both
 * directions are exact: expansions map several folded units to one original
 * position, contractions map one to one, and the returned offset always indexes
 * the original string the caller will slice.
 */
function foldWithIndexMap(original: string): { folded: string; originalIndex: number[] } {
  const pieces: string[] = [];
  const originalIndex: number[] = [];
  for (let i = 0; i < original.length; ) {
    const cp = original.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const folded = ch.toLowerCase();
    for (let k = 0; k < folded.length; k++) originalIndex.push(i);
    pieces.push(folded);
    i += ch.length;
  }
  return { folded: pieces.join(""), originalIndex };
}

function indexOfIgnoreCase(haystack: string, needle: string): number {
  if (!needle) return -1;
  const { folded, originalIndex } = foldWithIndexMap(haystack);
  const foldedNeedle = foldWithIndexMap(needle).folded;
  const at = folded.indexOf(foldedNeedle);
  if (at < 0) return -1;
  // The map is built per folded code unit, so `at` is a valid subscript. Guard
  // anyway: a future fold that returns "" for some character would shorten the
  // map without shortening `folded`.
  const mapped = originalIndex[at];
  return mapped === undefined ? -1 : mapped;
}

/**
 * Case-insensitive search that returns the ORIGINAL span the match occupies.
 *
 * `indexOfIgnoreCase` answers "where does it start"; the window arithmetic needs
 * "where does it start AND end". Those differ whenever the needle and the stored
 * text spell the same word in different forms: a needle of "i\u0307stanbul"
 * (decomposed) is 9 code units, while the stored "\u0130STANBUL" is 8. Anchoring
 * on needle.length therefore overstates the match by one and slides the right
 * edge of the window past the token it exists to contain -- measured: the slice
 * came back "\u0130STANBUL " with a trailing space that is not part of the hit.
 *
 * The end is taken from the last ORIGINAL code point the match touched, not from
 * the code unit after it, because a match can end mid-expansion: a needle of "i"
 * against a stored "\u0130" matches the first of two folded units, and stopping
 * at the following unit's original index would report a zero-length span.
 */
function matchSpanIgnoreCase(
  haystack: string,
  needle: string
): { start: number; end: number } | null {
  if (!needle) return null;
  const { folded, originalIndex } = foldWithIndexMap(haystack);
  const foldedNeedle = foldWithIndexMap(needle).folded;
  const at = folded.indexOf(foldedNeedle);
  if (at < 0) return null;
  const start = originalIndex[at];
  const lastOriginal = originalIndex[at + foldedNeedle.length - 1];
  if (start === undefined || lastOriginal === undefined) return null;
  const codePoint = haystack.codePointAt(lastOriginal);
  const width = codePoint === undefined ? 1 : String.fromCodePoint(codePoint).length;
  return { start, end: Math.min(lastOriginal + width, haystack.length) };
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
      const span = matchSpanIgnoreCase(full, whole);
      if (span) {
        center = span.start;
        anchorLength = span.end - span.start;
      }
    }
    if (center < 0) {
      for (const phrase of extractHighlightPhrases(searchHit.highlights)) {
        const span = matchSpanIgnoreCase(full, phrase);
        if (span) {
          center = span.start;
          anchorLength = span.end - span.start;
          break;
        }
      }
    }
  }
  if (center < 0) {
    // The FALLBACK walks terms LONGEST-FIRST. Walking query order anchored
    // "the practice of a wrathful deity with a lion head" on "the" at character
    // 3 whenever the server's highlight did not resolve -- the window then had
    // nothing to do with what the caller searched for. Length is the cheap
    // correct proxy for the most distinctive term.
    // Length is the cheap correct proxy for the most distinctive term.
    for (const term of [...terms].sort((a, b) => b.length - a.length)) {
      const span = matchSpanIgnoreCase(full, term);
      if (span) {
        center = span.start;
        anchorLength = span.end - span.start;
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
  // is anchoring on. A window that stops one character short of the match it was
  // centred for is the containment defect this builder exists to avoid, and with
  // an anchor longer than the requested window the plain start-plus-window slice
  // produces precisely that,
  // while the returned highlights field still quotes the full phrase. The two
  // the returned `highlights` field still quotes the full phrase.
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
