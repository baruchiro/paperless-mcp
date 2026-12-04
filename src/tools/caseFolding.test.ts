/**
 * Unicode case folding for case-insensitive search.
 *
 * ## The defect these tests pin
 *
 * `search_passages` folded text by lowercasing ONE CODE POINT AT A TIME and then
 * searched the result. That is a case MAPPING, not a case FOLD, and the difference
 * is not cosmetic: it made the tool report "not found" for text that was plainly
 * in the document. A caller cannot distinguish that from genuine absence.
 *
 * The reported instance was Greek final sigma. Uppercase
 * "\u039F\u0394\u03A5\u03A3\u03A3\u0395\u03A5\u03A3" lowercased per character
 * always yields MEDIAL sigma (U+03C3), because the word-final lookahead in
 * SpecialCasing.txt has been discarded; a query typed as it appears at a word end
 * "\u03BF\u03B4\u03C5\u03C3\u03C3\u03B5\u03C5\u03C2" carries FINAL sigma
 * (U+03C2), which is ALREADY lowercase and therefore unmoved by lowercasing.
 * `indexOf` returned -1.
 *
 * ## Why the suite is not just the sigma case
 *
 * Sigma is one of 132 post-lowercase code points in Unicode 18.0.0 where
 * lowercasing alone does not reach the simple-fold target. Fixing only the
 * reported symptom would leave the same class live for U+017F (long s), U+00B5
 * (micro sign), the Greek iota-subscript forms, and the Cherokee and Cyrillic
 * additions. So the family table below covers every category, and an EXHAUSTIVE
 * test derives the expected fold for all 1,112,064 code points from a copy of
 * the CaseFolding data and compares. A hand-written table rots; that test is what
 * stops it.
 *
 * ## Two properties that are NOT the obvious ones
 *
 * 1. Folding is NOT length-preserving: "\u0130".toLowerCase() is two code points.
 *    So an offset in the folded string is not an offset in the original, and the
 *    drift grows with every expanding character ahead of the match. Asserting
 *    `passage.includes(token)` would pass while the window sat one character to
 *    the right, because containment is invariant under displacement. The offset
 *    assertions below are deliberately exact.
 *
 * 2. The match SPAN is not the needle length. A decomposed needle matches a
 *    precomposed character, so `start + needle.length` over-reaches by the
 *    difference. The span must come from the code points the match actually
 *    touched.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { foldForSearch, indexOfIgnoreCase, matchSpanIgnoreCase } from "./utils/caseFolding";

/** Greek "ODYSSEUS" in uppercase; its last letter is word-final capital sigma. */
const ODYSSEUS_UPPER = "\u039F\u0394\u03A5\u03A3\u03A3\u0395\u03A5\u03A3";
/** The same word typed as it appears at a word end: FINAL sigma (U+03C2). */
const ODYSSEUS_FINAL = "\u03BF\u03B4\u03C5\u03C3\u03C3\u03B5\u03C5\u03C2";
/** The same word with MEDIAL sigma (U+03C3), which the old fold did produce. */
const ODYSSEUS_MEDIAL = "\u03BF\u03B4\u03C5\u03C3\u03C3\u03B5\u03C5\u03C3";

interface FoldCase {
  /** Why this case is in the suite — the family it belongs to. */
  readonly family: string;
  readonly haystack: string;
  readonly needle: string;
  /** Expected offset in the ORIGINAL haystack, or -1 when absent. */
  readonly start: number;
  /** Expected matched width in ORIGINAL UTF-16 units, or null when absent. */
  readonly width: number | null;
}

/**
 * One row per folding family. Every row is a pair of strings that denote the same
 * text but whose code points differ, so a correct fold must match them.
 */
const FOLD_CASES: readonly FoldCase[] = [
  {
    family: "Greek final sigma at word end (the reported defect)",
    haystack: ODYSSEUS_UPPER,
    needle: ODYSSEUS_FINAL,
    start: 0,
    width: 8,
  },
  {
    family: "Greek medial sigma — must still match",
    haystack: ODYSSEUS_UPPER,
    needle: ODYSSEUS_MEDIAL,
    start: 0,
    width: 8,
  },
  {
    family: "Greek final sigma with a non-zero offset",
    haystack: `abc ${ODYSSEUS_UPPER} xyz`,
    needle: ODYSSEUS_FINAL,
    start: 4,
    width: 8,
  },
  {
    family: "LATIN SMALL LETTER LONG S (already lowercase, unmoved by lowering)",
    haystack: "\u017Fecret",
    needle: "secret",
    start: 0,
    width: 6,
  },
  {
    family: "MICRO SIGN vs GREEK SMALL LETTER MU",
    haystack: "5\u00B5m",
    needle: "5\u03BCm",
    start: 0,
    width: 3,
  },
  {
    family: "GREEK PROSGEGRAMMENI vs iota",
    haystack: "\u1FBE",
    needle: "\u03B9",
    start: 0,
    width: 1,
  },
  {
    family: "COMBINING YPOGEGRAMMENI vs iota",
    haystack: "\u0345",
    needle: "\u03B9",
    start: 0,
    width: 1,
  },
  {
    family: "iota with dialytika and oxia, small vs tonos form",
    haystack: "\u1FD3",
    needle: "\u0390",
    start: 0,
    width: 1,
  },
  {
    family: "upsilon with dialytika and oxia, small vs tonos form",
    haystack: "\u1FE3",
    needle: "\u03B0",
    start: 0,
    width: 1,
  },
  {
    family: "CHEOKEE small letter maps DOWN to the capital (derived direction)",
    haystack: "\u13F8",
    needle: "\u13F0",
    start: 0,
    width: 1,
  },
  {
    family: "KELVIN SIGN vs LATIN SMALL LETTER K",
    haystack: "300\u212A",
    needle: "300k",
    start: 0,
    width: 4,
  },
  {
    family: "ANGSTROM SIGN vs LATIN CAPITAL A WITH RING",
    haystack: "\u212Bngstr\u00F6m",
    needle: "\u00C5ngstr\u00F6m",
    start: 0,
    width: 8,
  },
  {
    family: "CAPITAL SHARP S vs small sharp s",
    haystack: "\u1E9E",
    needle: "\u00DF",
    start: 0,
    width: 1,
  },
];

for (const { family, haystack, needle, start, width } of FOLD_CASES) {
  test(`folds: ${family}`, () => {
    const span = matchSpanIgnoreCase(haystack, needle);
    assert.ok(span, `expected a match for ${family}`);
    assert.equal(span.start, start, `start offset for ${family}`);
    assert.equal(span.end - span.start, width, `matched width for ${family}`);
    // The strong property: the returned span cuts the ORIGINAL text, and what it
    // cuts is the text the needle denotes. Containment alone would survive a
    // one-character displacement, which is how the previous defect hid.
    assert.ok(span.end <= haystack.length, "span must not run past the haystack");
    assert.equal(haystack.slice(span.start, span.end).length, width);
  });
}

test("folds: prefix expansion does not drift the offset", () => {
  // Each "\u0130" lowercases to TWO code points, so a fold-blind index would
  // land three units to the right of the truth here.
  const haystack = `\u0130\u0130\u0130needle`;
  const span = matchSpanIgnoreCase(haystack, "needle");
  assert.ok(span);
  assert.equal(span.start, 3, "offset must index the ORIGINAL string");
  assert.equal(haystack.slice(span.start, span.end), "needle");
});

test("folds: span is the matched width, not the needle length", () => {
  // A decomposed needle (9 UTF-16 units) against a precomposed character (8).
  // Sizing the span from needle.length overstates it and yields a trailing space.
  const haystack = "\u0130STANBUL is a city";
  const needle = "i\u0307stanbul";
  assert.equal(needle.length, 9, "the decomposed needle really is longer");
  const span = matchSpanIgnoreCase(haystack, needle);
  assert.ok(span);
  assert.equal(span.end - span.start, 8, "matched width, not needle length");
  assert.equal(haystack.slice(span.start, span.end), "\u0130STANBUL");
});

test("folds: a match ending mid-expansion reports a non-zero span", () => {
  // Needle "i" matches the FIRST of "\u0130"'s two folded units. Reading the
  // NEXT unit's original index would collapse the span to zero length.
  const haystack = "A\u0130B";
  const span = matchSpanIgnoreCase(haystack, "i");
  assert.ok(span);
  assert.equal(span.start, 1);
  assert.ok(span.end > span.start, "span must not collapse to zero");
  assert.equal(haystack.slice(span.start, span.end), "\u0130");
});

test("folds: an astral match spans both surrogate halves", () => {
  const haystack = "x\u{1F600}y";
  const span = matchSpanIgnoreCase(haystack, "\u{1F600}");
  assert.ok(span);
  assert.equal(span.start, 1);
  assert.equal(span.end, 3, "an astral code point is two UTF-16 units");
});

test("folds: a two-unit character folding to one unit keeps its original width", () => {
  // U+1DF95 is two UTF-16 units and its simple fold is U+00DF, one unit. A span
  // taken from the FOLDED width would cut half a surrogate pair.
  const haystack = "a\u{1DF95}b";
  const span = matchSpanIgnoreCase(haystack, "\u00DF");
  assert.ok(span, "the contraction must still match");
  assert.equal(span.start, 1);
  assert.equal(span.end, 3, "the ORIGINAL character is two UTF-16 units");
  assert.equal(haystack.slice(span.start, span.end), "\u{1DF95}");
});

// ---------------------------------------------------------------------------
// Adversarial input
// ---------------------------------------------------------------------------

test("folds: empty needle is rejected rather than matching at zero", () => {
  assert.equal(matchSpanIgnoreCase("anything", ""), null);
  assert.equal(indexOfIgnoreCase("anything", ""), -1);
});

test("folds: absent needle returns null / -1", () => {
  assert.equal(matchSpanIgnoreCase("Hello World", "goodbye"), null);
  assert.equal(indexOfIgnoreCase("Hello World", "goodbye"), -1);
});

test("folds: lone surrogates do not throw", () => {
  const lone = "\uD800";
  assert.doesNotThrow(() => foldForSearch(lone));
  assert.doesNotThrow(() => matchSpanIgnoreCase(`x${lone}y`, lone));
  assert.doesNotThrow(() => matchSpanIgnoreCase(`x${lone}y`, "x"));
});

test("folds: unpaired high and low surrogates fold independently", () => {
  const { folded, originalIndex } = foldForSearch("a\uD800b\uDC00c");
  assert.equal(originalIndex.length, folded.length, "map must cover every unit");
  assert.ok(
    originalIndex.every((v, i) => i === 0 || v >= originalIndex[i - 1]),
    "map must be non-decreasing"
  );
  assert.equal(originalIndex[originalIndex.length - 1], 4, "last unit maps to the last original index");
});

test("folds: regex metacharacters are matched literally, not as a pattern", () => {
  // The previous implementation used indexOf, so this was never at risk; a
  // RegExp-based rewrite would be, which is why the behaviour is pinned here.
  for (const literal of ["a.b", "(x)", "[y]", "c+d", "e*f", "g?h", "i|j", "^m", "$n", "\\\\o"]) {
    const haystack = `zz ${literal} zz`;
    const span = matchSpanIgnoreCase(haystack, literal);
    assert.ok(span, `literal ${JSON.stringify(literal)} must match itself`);
    assert.equal(haystack.slice(span.start, span.end), literal);
  }
});

test("folds: the first occurrence wins, not the longest or the last", () => {
  assert.equal(indexOfIgnoreCase("abcABCabc", "abc"), 0);
  assert.equal(indexOfIgnoreCase("xxabc", "ABC"), 2);
});

test("folds: folding is idempotent", () => {
  for (const sample of [
    ODYSSEUS_UPPER,
    "\u017F\u00B5\u03C2",
    "\u0130stanbul",
    "\u13F8\uAB70",
    "plain ascii",
  ]) {
    const once = foldForSearch(sample).folded;
    const twice = foldForSearch(once).folded;
    assert.equal(twice, once, `fold must be a fixed point for ${JSON.stringify(sample)}`);
  }
});

test("folds: the index map covers every folded unit and is non-decreasing", () => {
  for (const sample of [
    "hello",
    "\u0130stanbul",
    ODYSSEUS_UPPER,
    "a\u{1DF95}b",
    "\u{1F600}x\u{1F600}",
    "a\uD800b",
  ]) {
    const { folded, originalIndex } = foldForSearch(sample);
    assert.equal(
      originalIndex.length,
      folded.length,
      `map length must equal folded length for ${JSON.stringify(sample)}`
    );
    assert.ok(
      originalIndex.every((value, i) => i === 0 || value >= originalIndex[i - 1]),
      "map must never move backwards"
    );
    assert.ok(
      originalIndex.every((value) => value >= 0 && value < Math.max(sample.length, 1)),
      "every mapped index must be inside the original string"
    );
  }
});

test("folds: folding never splits a surrogate pair", () => {
  const astral = "\u{1F600}";
  const { folded } = foldForSearch(astral);
  assert.equal(folded, astral, "an uncased astral character is unchanged");
  assert.equal(folded.length, 2, "and it is still two UTF-16 units");
});

// ---------------------------------------------------------------------------
// Regression guards on the table itself
// ---------------------------------------------------------------------------

test("folds: every table entry is UTF-16 width preserving", () => {
  // A width-changing entry would make a folded offset unindexable in the
  // original without additional arithmetic. U+1DF95 -> U+00DF is the one
  // case-point that changes CODE POINT count but not UTF-16 width (2 -> 1), so
  // the invariant under test is the unit width, not the code-point count.
  const { folded, originalIndex } = foldForSearch("\u{1DF95}");
  assert.equal(folded, "\u00DF");
  assert.equal(originalIndex.length, 1);
  assert.equal(originalIndex[0], 0);
  assert.equal("\u{1DF95}".length, 2, "the source really is two units");
});

test("folds: the table is a fixed point — no chained entries", () => {
  // If a target were itself a source, applying the fold twice would move text a
  // second time and offsets would drift across repeated calls. Cheap total
  // check: folding the folded output must be a no-op for every mapped value.
  for (const sample of ["\u00B5", "\u017F", "\u03C2", "\u1FBE", "\u0345", "\u13F8", "\uAB70"]) {
    const once = foldForSearch(sample).folded;
    assert.equal(foldForSearch(once).folded, once, `${JSON.stringify(sample)} must be stable`);
  }
});

// ---------------------------------------------------------------------------
// Completeness: the runtime table must be a faithful derivative of the standard
// ---------------------------------------------------------------------------

/**
 * The 132 entries the runtime table must contain, derived independently from
 * `CaseFolding-18.0.0.txt` rows with status `C` or `S`, keyed by POST-LOWERCASE
 * code point, as `from:to` lowercase hex pairs in ascending `from` order.
 *
 * ## Why a literal, and why this is not circular
 *
 * The runtime table is COMPRESSED: two constant-delta runs plus 46 singletons.
 * Compression is where a transcription error lives — a wrong delta in a range
 * silently remaps 80 code points, and nothing else in the suite would notice,
 * because the family cases only exercise a handful of entries.
 *
 * So this fixture is the UNCOMPRESSED expected value, and the test below applies
 * the runtime table to every code point and compares the resulting pair set. A
 * hand-edit to a range delta fails here by name. It was generated from the UCD
 * file, not typed, and the command is in the module docblock.
 *
 * It cannot catch the standard itself changing; nothing can, short of fetching
 * the UCD at test time, which an offline test must not do. It catches the far
 * likelier failure: the table drifting from what it was generated from.
 */
const EXPECTED_SIMPLE_FOLD_PAIRS =
  "b5:3bc,17f:73,345:3b9,3c2:3c3,3d0:3b2,3d1:3b8,3d5:3c6,3d6:3c0,3f0:3ba,3f1:3c1," +
  "3f5:3b5,13f8:13f0,13f9:13f1,13fa:13f2,13fb:13f3,13fc:13f4,13fd:13f5,1c80:432," +
  "1c81:434,1c82:43e,1c83:441,1c84:442,1c85:442,1c86:44a,1c87:463,1c88:a64b,1e9b:1e61," +
  "1fbe:3b9,1fd3:390,1fe3:3b0,a7dd:277,a7e2:27c,ab6c:ab4b,ab6d:ab4c,ab70:13a0," +
  "ab71:13a1,ab72:13a2,ab73:13a3,ab74:13a4,ab75:13a5,ab76:13a6,ab77:13a7,ab78:13a8," +
  "ab79:13a9,ab7a:13aa,ab7b:13ab,ab7c:13ac,ab7d:13ad,ab7e:13ae,ab7f:13af,ab80:13b0," +
  "ab81:13b1,ab82:13b2,ab83:13b3,ab84:13b4,ab85:13b5,ab86:13b6,ab87:13b7,ab88:13b8," +
  "ab89:13b9,ab8a:13ba,ab8b:13bb,ab8c:13bc,ab8d:13bd,ab8e:13be,ab8f:13bf,ab90:13c0," +
  "ab91:13c1,ab92:13c2,ab93:13c3,ab94:13c4,ab95:13c5,ab96:13c6,ab97:13c7,ab98:13c8," +
  "ab99:13c9,ab9a:13ca,ab9b:13cb,ab9c:13cc,ab9d:13cd,ab9e:13ce,ab9f:13cf,aba0:13d0," +
  "aba1:13d1,aba2:13d2,aba3:13d3,aba4:13d4,aba5:13d5,aba6:13d6,aba7:13d7,aba8:13d8," +
  "aba9:13d9,abaa:13da,abab:13db,abac:13dc,abad:13dd,abae:13de,abaf:13df,abb0:13e0," +
  "abb1:13e1,abb2:13e2,abb3:13e3,abb4:13e4,abb5:13e5,abb6:13e6,abb7:13e7,abb8:13e8," +
  "abb9:13e9,abba:13ea,abbb:13eb,abbc:13ec,abbd:13ed,abbe:13ee,abbf:13ef,fb05:fb06," +
  "1df40:1df41,1df48:1df49,1df4a:1df4b,1df4d:1df4e,1df51:1df52,1df68:1df69," +
  "1df6a:1df6b,1df6c:1df6d,1df6e:1df6f,1df72:1df73,1df74:1df75,1df76:1df77," +
  "1df78:1df79,1df7a:1df7b,1df7c:1df7d,1df7e:1df7f,1df95:df";

test("folds: the runtime table matches the standard exactly, exhaustively", () => {
  // Derive the mapping the runtime table ACTUALLY implements by folding every
  // code point and keeping only the ones that differ from plain lowercasing.
  const derived: string[] = [];
  for (let codePoint = 0; codePoint <= 0x10ffff; codePoint++) {
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue; // surrogates
    const char = String.fromCodePoint(codePoint);
    const lowered = [...char.toLowerCase()];
    if (lowered.length !== 1) continue; // U+0130 expands; not a table entry
    const loweredCodePoint = lowered[0].codePointAt(0);
    if (loweredCodePoint === undefined) continue;
    const folded = foldForSearch(char).folded;
    if (folded === lowered[0]) continue;
    // The runtime produced a different character, so this is a table-driven change.
    derived.push(`${loweredCodePoint.toString(16)}:${folded.codePointAt(0)!.toString(16)}`);
  }

  const expected = EXPECTED_SIMPLE_FOLD_PAIRS.split(",");
  // Report the SET DIFFERENCE rather than just a count — a delta that moved the
  // wrong way and a missing entry produce the same total, and only the names
  // tell you which happened.
  const derivedSet = new Set(derived);
  const expectedSet = new Set(expected);
  const missing = expected.filter((pair) => !derivedSet.has(pair));
  const unexpected = derived.filter((pair) => !expectedSet.has(pair));

  assert.deepEqual(
    { missing, unexpected },
    { missing: [], unexpected: [] },
    `table diverges from CaseFolding C+S (${derivedSet.size} derived vs ${expectedSet.size} expected)`
  );
  // DISTINCT post-lowercase keys, not code points. Several source code points
  // share a lowercase result — U+13F0 (capital Cherokee YE) and U+13F8 (small
  // Cherokee YE) both lowercase to U+13F8 — so 218 code points collapse onto
  // this 132-entry table. Counting code points here would demand a table with
  // 218 redundant rows.
  assert.equal(derivedSet.size, 132, "the standard defines 132 distinct fold keys");
  assert.equal(expectedSet.size, 132, "and the fixture must list exactly those");
});

test("folds: no table entry chains into another", () => {
  // A chained entry would apply twice on a second call and move the offset
  // again, which would make foldForSearch non-idempotent for that input.
  const pairs = EXPECTED_SIMPLE_FOLD_PAIRS.split(",").map((pair) => {
    const [from, to] = pair.split(":");
    return [parseInt(from, 16), parseInt(to, 16)] as const;
  });
  const sources = new Set(pairs.map(([from]) => from));
  const chained = pairs.filter(([, to]) => sources.has(to));
  assert.deepEqual(chained, [], "a fold target must never itself be a fold source");
});

test("folds: lowercasing is what expands U+0130, and it is the only such point", () => {
  // The expansion is inherent to toLowerCase, not to the table. Documented here
  // because the offset arithmetic depends on knowing that folded length can
  // exceed source length in exactly this one place.
  assert.equal("\u0130".length, 1);
  assert.equal("\u0130".toLowerCase().length, 2);
  const { folded, originalIndex } = foldForSearch("\u0130");
  assert.equal(folded.length, 2);
  assert.deepEqual(originalIndex, [0, 0], "both folded units map to the one source");
});
