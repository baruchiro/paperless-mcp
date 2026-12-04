/**
 * Unicode-correct case-insensitive folding, with an index map back to the
 * ORIGINAL string so callers can slice and highlight the real text.
 *
 * ## Why this exists
 *
 * `toLowerCase()` is a case MAPPING. What case-insensitive search needs is a
 * case FOLD. Unicode keeps these in two separate data files because they are
 * genuinely different operations, and using one where the other is required
 * produces silent FALSE NEGATIVES -- a search that reports "not found" for text
 * that is plainly present. That failure is indistinguishable, from the caller's
 * side, from the document not containing the word.
 *
 * Three hazards, all measured against Unicode 18.0.0.
 *
 * ### 1. Case mapping is context-sensitive; folding is not
 *
 * `SpecialCasing.txt` maps a capital sigma to FINAL sigma at word-end and to
 * MEDIAL sigma everywhere else:
 *
 *     03A3; 03C2; 03A3; 03A3; Final_Sigma; # GREEK CAPITAL LETTER SIGMA
 *
 * Folding one code point at a time always takes the medial branch, because the
 * lookahead the rule depends on has been discarded. So a document containing
 * "\u039F\u0394\u03A5\u03A3\u03A3\u0395\u03A5\u03A3" (ODYSSEUS, uppercase)
 * folds per-character to a string ending in MEDIAL sigma, while a query typed as
 * it appears at the end of a word
 * "\u03BF\u03B4\u03C5\u03C3\u03C3\u03B5\u03C5\u03C2" folds to a string
 * ending in FINAL sigma. `indexOf` returns -1. The word is in the document and
 * the search says it is not.
 *
 * Note which half never moves: final sigma is ALREADY lowercase, so
 * `toLowerCase` is the identity on it. The mapping has no mechanism to say these
 * two characters are the same letter, because that is `CaseFolding.txt`'s job.
 *
 * ### 2. Asymmetric pairs that lowercasing cannot unify
 *
 * Some characters are already lowercase and are their own lowercase result, so
 * no amount of lowercasing unifies them with a DIFFERENT character that folds to
 * the same target. Measured examples:
 *
 *     U+017F LATIN SMALL LETTER LONG S   stays U+017F
 *     U+0073 LATIN SMALL LETTER S        stays U+0073   <- same letter
 *     U+00B5 MICRO SIGN                  stays U+00B5
 *     U+03BC GREEK SMALL LETTER MU       stays U+03BC   <- same letter
 *
 * There are 132 such post-lowercase code points in Unicode 18.0.0. A fix that
 * special-cases only sigma closes one of them, which is why this module carries
 * the whole set rather than a patch for the reported symptom.
 *
 * ### 3. Lowercasing is not length-preserving
 *
 * `"\u0130".toLowerCase()` is TWO code points (`i` + COMBINING DOT ABOVE) --
 * the only length-increasing entry in all of `toLowerCase`. Any offset computed
 * in a folded copy then drifts past the real match in the original: with 300
 * `\u0130` characters ahead of the term, the folded string is 300 units longer
 * and a naive index points 300 units to the right of the truth.
 *
 * ## What this module does
 *
 * Fold one code point at a time -- which is forced by the offset requirement, and
 * is why the SIMPLE fold is used rather than the full one -- then repair the
 * mapping's blind spots with a table derived from `CaseFolding.txt` rows whose
 * status is `C` or `S`.
 *
 * `C + S` is the simple fold, and its defining property is that it never
 * lengthens a string: the file reserves status `F` for "mappings that cause
 * strings to grow in length". So every entry is a 1:1 code-point map, and one
 * folded unit sequence per original code point is preserved. That is what keeps
 * offset translation well-defined, and it is asserted by test rather than
 * assumed.
 *
 * The FULL fold (`C + F`) is deliberately not used. It would map `\u00DF` to
 * `ss` and `\uFB01` to `fi` -- real capabilities, but many-to-one, so a match
 * could begin or end inside another character's folded expansion and "the span
 * the match occupies" stops having a single answer. Matching `Strasse` against
 * `Stra\u00DFe` is a genuinely different feature; half-implementing it here would
 * be worse than not offering it.
 *
 * ## One deliberate deviation from pure simple folding
 *
 * `U+0130` has only `F` and `T` rows in `CaseFolding.txt` -- no `C` or `S` -- so
 * a strict simple fold leaves it alone. That would REGRESS a case which already
 * works: `"\u0130stanbul"` matching `"i\u0307stanbul"`. Those two strings are
 * canonically equivalent under NFD/NFC, and the lowercase expansion is what makes
 * them compare equal here. So the lowercase expansion is kept for that one code
 * point and the table is built around it. Normalization is a separate concern and
 * is not attempted: `"\u00C5"` and `"A\u030A"` still do not match, under this or
 * any other case operation.
 *
 * ## Provenance and regeneration
 *
 * Generated from `CaseFolding-18.0.0.txt` (2026-02-03), rows with status `C` or
 * `S` only. To regenerate: for every code point, compute
 * `simpleFold(cp)` and compare it against `toLowerCase(cp)`; where they differ,
 * record the pair keyed by the POST-LOWERCASE value; dedupe; then compress into
 * constant-delta runs of four or more. The regression suite re-runs that same
 * derivation against a re-parsed table, so a stale table fails a test instead of
 * rotting silently.
 */

const FOLD_RANGES: ReadonlyArray<readonly [number, number, number]> = [
  // U+13F8..U+13FD: 6 contiguous code points, constant target delta -8
  [0x13F8, 0x13FD, -8],
  // U+AB70..U+ABBF: 80 contiguous code points, constant target delta -38864
  [0xAB70, 0xABBF, -38864],
];

const FOLD_SINGLES: ReadonlyArray<readonly [number, number]> = [
  [0x00B5, 0x03BC], [0x017F, 0x0073], [0x0345, 0x03B9], [0x03C2, 0x03C3],
  [0x03D0, 0x03B2], [0x03D1, 0x03B8], [0x03D5, 0x03C6], [0x03D6, 0x03C0],
  [0x03F0, 0x03BA], [0x03F1, 0x03C1], [0x03F5, 0x03B5], [0x1C80, 0x0432],
  [0x1C81, 0x0434], [0x1C82, 0x043E], [0x1C83, 0x0441], [0x1C84, 0x0442],
  [0x1C85, 0x0442], [0x1C86, 0x044A], [0x1C87, 0x0463], [0x1C88, 0xA64B],
  [0x1E9B, 0x1E61], [0x1FBE, 0x03B9], [0x1FD3, 0x0390], [0x1FE3, 0x03B0],
  [0xA7DD, 0x0277], [0xA7E2, 0x027C], [0xAB6C, 0xAB4B], [0xAB6D, 0xAB4C],
  [0xFB05, 0xFB06], [0x1DF40, 0x1DF41], [0x1DF48, 0x1DF49], [0x1DF4A, 0x1DF4B],
  [0x1DF4D, 0x1DF4E], [0x1DF51, 0x1DF52], [0x1DF68, 0x1DF69], [0x1DF6A, 0x1DF6B],
  [0x1DF6C, 0x1DF6D], [0x1DF6E, 0x1DF6F], [0x1DF72, 0x1DF73], [0x1DF74, 0x1DF75],
  [0x1DF76, 0x1DF77], [0x1DF78, 0x1DF79], [0x1DF7A, 0x1DF7B], [0x1DF7C, 0x1DF7D],
  [0x1DF7E, 0x1DF7F], [0x1DF95, 0x00DF],
];

/**
 * Post-lowercase code point -> its simple-fold target, for the 132 code points
 * where lowercasing alone does not reach it.
 *
 * Built once at module load: two constant-delta runs cover 86 entries, and the
 * remaining 46 are listed individually because they are scattered singletons.
 */
const SIMPLE_FOLD: ReadonlyMap<number, number> = (() => {
  const map = new Map<number, number>();
  for (const [start, end, delta] of FOLD_RANGES) {
    for (let codePoint = start; codePoint <= end; codePoint++) {
      map.set(codePoint, codePoint + delta);
    }
  }
  for (const [from, to] of FOLD_SINGLES) map.set(from, to);
  return map;
})();

/** The fold output plus the map that makes it meaningful. */
export interface FoldedText {
  /** The folded string. Its length MAY differ from the source length. */
  folded: string;
  /**
   * `originalIndex[k]` is the UTF-16 index, in the ORIGINAL string, of the code
   * point that produced folded unit `k`. Its length always equals
   * `folded.length`, so a folded offset is always a valid subscript.
   */
  originalIndex: number[];
}

/**
 * Folds a string for case-insensitive comparison, keeping a map from every folded
 * UTF-16 unit back to the original code point that produced it.
 *
 * Work is done one code point at a time, which is what preserves the map. The
 * order is: lowercase the code point (this may expand `U+0130` to two code
 * points), then apply the simple-fold table to each resulting code point. Both
 * steps are needed -- the table is keyed on POST-lowercase values because that is
 * the form lowercasing actually produces.
 *
 * The index pushed for folded unit `k` is `i`, the original start of the source
 * code point, for every unit that code point emitted. So an expansion
 * (`U+0130` -> 2 units) maps both units back to one original position, and a
 * contraction (`U+1DF95`, 2 UTF-16 units, folds to `U+00DF`, 1 unit) maps its one
 * unit back to the start of the original surrogate pair. Both directions are
 * therefore faithful for computing a match START.
 *
 * Resolving a match END is different: it needs the width of the original code
 * point, not just its index. Callers that need a span should use
 * `matchSpanIgnoreCase`, which does that arithmetic.
 */
export function foldForSearch(original: string): FoldedText {
  const parts: string[] = [];
  const originalIndex: number[] = [];
  for (let i = 0; i < original.length; ) {
    const codePoint = original.codePointAt(i);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    // Lowercase FIRST: the table is keyed on post-lowercase values, and this is
    // the step that produces them. `for...of` iterates by code point, so a
    // two-code-point expansion is handled without splitting a surrogate pair.
    let out = "";
    for (const loweredChar of char.toLowerCase()) {
      const loweredCodePoint = loweredChar.codePointAt(0);
      if (loweredCodePoint === undefined) continue;
      out += String.fromCodePoint(SIMPLE_FOLD.get(loweredCodePoint) ?? loweredCodePoint);
    }
    for (let unit = 0; unit < out.length; unit++) originalIndex.push(i);
    parts.push(out);
    i += char.length;
  }
  return { folded: parts.join(""), originalIndex };
}

/**
 * Case-insensitive substring search returning an offset valid in the ORIGINAL
 * string, or -1 when absent.
 *
 * A plain `haystack.toLowerCase().indexOf(needle.toLowerCase())` returns an index
 * into the FOLDED string, which drifts whenever an expanding character precedes
 * the match. Folding through `foldForSearch` and then translating the winning
 * position through `originalIndex` keeps the answer indexed to what the caller
 * will actually slice.
 */
export function indexOfIgnoreCase(haystack: string, needle: string): number {
  if (!needle) return -1;
  const { folded, originalIndex } = foldForSearch(haystack);
  const foldedNeedle = foldForSearch(needle).folded;
  const at = folded.indexOf(foldedNeedle);
  if (at < 0) return -1;
  // The map is built per folded unit, so `at` is a valid subscript by
  // construction. Guard anyway: a fold that ever returned "" for a character
  // would shorten the map without shortening `folded`.
  const mapped = originalIndex[at];
  return mapped === undefined ? -1 : mapped;
}

/**
 * Case-insensitive search returning the ORIGINAL span the match occupies, or null.
 *
 * `indexOfIgnoreCase` answers "where does it start"; the window arithmetic in
 * `buildSearchPassage` needs "where does it start AND end". Those differ whenever
 * the needle and the stored text spell the same word in different forms: a needle
 * of `"i\u0307stanbul"` (decomposed, 9 UTF-16 units) matches a stored
 * `"\u0130STANBUL"` (precomposed, 8), so anchoring on `needle.length` overstates
 * the match by one and slides the window's right edge past the token it exists to
 * contain. Measured: the slice came back `"\u0130STANBUL "`, with a trailing
 * space that is not part of the hit.
 *
 * The end is taken from the LAST ORIGINAL CODE POINT the match touched, not from
 * the folded unit after it, because a match can end mid-expansion: a needle of
 * `"i"` against a stored `"\u0130"` matches the first of that character's two
 * folded units, and reading the NEXT unit's original index would report a
 * zero-length span.
 */
export function matchSpanIgnoreCase(
  haystack: string,
  needle: string
): { start: number; end: number } | null {
  if (!needle) return null;
  const { folded, originalIndex } = foldForSearch(haystack);
  const foldedNeedle = foldForSearch(needle).folded;
  const at = folded.indexOf(foldedNeedle);
  if (at < 0) return null;
  const start = originalIndex[at];
  const lastOriginal = originalIndex[at + foldedNeedle.length - 1];
  if (start === undefined || lastOriginal === undefined) return null;
  // The original code point may be a surrogate pair, so its width is 1 or 2
  // UTF-16 units. `String.prototype.length` of the decoded code point is that
  // width without needing a surrogate test.
  const codePoint = haystack.codePointAt(lastOriginal);
  const width = codePoint === undefined ? 1 : String.fromCodePoint(codePoint).length;
  return { start, end: Math.min(lastOriginal + width, haystack.length) };
}
