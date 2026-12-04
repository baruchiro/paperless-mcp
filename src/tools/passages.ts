import { Document, DocumentsResponse, SearchHit } from "../api/types";
import { PaperlessAPI } from "../api/PaperlessAPI";
import { BuildDocumentQueryArgs, buildDocumentQueryString } from "./utils/documentQuery";

/**
 * Passage extraction and full-text search execution for `search_passages`.
 *
 * This module exists so the bounded-passage machinery can be read, tested and
 * reviewed on its own. `documents.ts` imports from here and registers the
 * tool; nothing in this file touches the server object, so every function is
 * a pure transformation over document text plus one thin search wrapper.
 */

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
} {
  const full = doc.content ?? "";
  // Anchor priority: (1) the server's own highlighted phrase, (2) the first
  // verbatim term occurrence, (3) the document head. The highlight is the
  // only anchor that survives whoosh stemming — the search index may match
  // word variants the stored text does not contain verbatim, and the first
  // query term can occur anywhere in the document, so anchoring on either
  // risks cutting a window that does not contain the actual hit.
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
      const idx = lowerFull.indexOf(whole.toLowerCase());
      if (idx >= 0) {
        center = idx;
        anchorLength = whole.length;
      }
    }
    if (center < 0) {
      for (const phrase of extractHighlightPhrases(searchHit.highlights)) {
        const idx = lowerFull.indexOf(phrase.toLowerCase());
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
      const idx = lowerFull.indexOf(term.toLowerCase());
      if (idx >= 0) {
        center = idx;
        anchorLength = term.length;
        break;
      }
    }
  }
  const resolved = center < 0 ? 0 : center;
  const start = Math.max(0, resolved - Math.floor(window / 2));
  // The end is widened only when doing so is required to CONTAIN the phrase it
  // is anchoring on, exactly as buildPassage in search.ts does. A window that
  // stops one character short of the match it was centred for is the containment
  // defect this builder exists to avoid, and with an anchor longer than the
  // requested window the plain start-plus-window slice produces precisely that,
  // while the returned highlights field still quotes the full phrase. The two
  // functions are documented as mirror images, so the widening has to exist in
  // both or the mirror lies.
  const anchorEnd = resolved + anchorLength;
  const passage = full.slice(start, Math.max(start + window, anchorEnd));
  return {
    id: doc.id,
    title: doc.title,
    ...(searchHit ? { score: searchHit.score, highlights: searchHit.highlights } : {}),
    passage,
    offset: start,
    content_length: full.length,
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
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#[xX]([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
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

/**
 * Defensive rewrite for django-watson full-text queries: strips apostrophes
 * (a known server-side 400 trigger) and rebalances double quotes. Returns
 * null when the rewrite leaves nothing searchable (caller should not retry).
 *
 * Django-ORM filter values are never rewritten -- only the full-text query
 * string, which is the one the server rejects opaquely.
 */
export function sanitizeFullTextQuery(query: string): string | null {
  let cleaned = query.replace(/[\u2018\u2019']/g, "");
  const quotes = (cleaned.match(/"/g) || []).length;
  if (quotes % 2 === 1) {
    cleaned = cleaned.replace(/"/g, " ");
  }
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  // A rewrite that leaves only operators/punctuation is not searchable.
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return null;
  return cleaned;
}

export interface SanitizedSearch {
  response: DocumentsResponse;
  querySanitized: boolean;
}

/**
 * Executes a full-text search with one sanitized retry.
 *
 * django-watson rejects some syntactically valid queries with an opaque HTTP
 * 400. On a 400 the query is defensively rewritten and attempted once more;
 * a persistent failure rethrows with the attempted queries attached so the
 * caller can see what was tried instead of guessing at the server's mood.
 */
export async function runDocumentSearch(
  api: PaperlessAPI,
  query: string,
  queryParams: BuildDocumentQueryArgs = {}
): Promise<SanitizedSearch> {
  const attempt = (q: string) =>
    api.getDocuments(buildDocumentQueryString({ ...queryParams, query: q }));
  try {
    return { response: await attempt(query), querySanitized: false };
  } catch (error) {
    const status = (error as { response?: { status?: number } })?.response
      ?.status;
    if (status !== 400) throw error;
    const sanitized = sanitizeFullTextQuery(query);
    if (sanitized === null || sanitized === query) {
      throw enrichSearchError(error, [query]);
    }
    try {
      return { response: await attempt(sanitized), querySanitized: true };
    } catch (retryError) {
      throw enrichSearchError(retryError, [query, sanitized]);
    }
  }
}

function enrichSearchError(error: unknown, queries: string[]): Error {
  const base = error instanceof Error ? error.message : String(error);
  return new Error(
    `${base}. Paperless full-text search rejected these queries: ${queries
      .map((q) => JSON.stringify(q))
      .join(", ")}. Try removing quotes or apostrophes, or use query_documents with tag/correspondent filters instead.`
  );
}
