import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildSearchPassage,
  decodeHighlightText,
  extractHighlightPhrases,
  extractSearchTerms,
} from "./passages";

// DEFECT PINNED: search_passages once returned a highlights string and a passage
// window that did not contain the phrase those highlights quoted, with an offset
// pointing somewhere else entirely.
//
// Root cause was HTML entity decoding. The server emits &#x27; for an apostrophe
// and the decoder handled only &#39; and &apos;, so every phrase containing one
// failed to resolve against the stored text. The anchor silently fell through to
// the document head and the window opened at offset 0 -- while highlights still
// displayed the phrase to the caller, who then could not find it in the passage.
//
// The lesson that outlives the fix: containment is the property the caller
// depends on, and the weak version of it (the passage contains SOME query word)
// passes while the window sits in the wrong place. So the property asserted here
// is the strong one -- the passage contains the phrase the highlights QUOTE, and
// the offset is consistent with where that phrase actually sits.
//
// This helper is exported so every future search tool can reuse the same check.

interface PassageResult {
  id?: number;
  title?: string;
  score?: number;
  highlights?: string;
  passage: string;
  offset: number;
  content_length: number;
}

const APOS = String.fromCharCode(39);

/**
 * Asserts a bounded passage is self-consistent with the document it came from.
 *
 * Three properties, in increasing strength:
 *  1. offset is a real position inside the document.
 *  2. passage is exactly the slice at offset -- not a re-flowed or re-cut text.
 *  3. the anchor phrase the highlights quote is actually present in the passage.
 */
function assertPassageIsSelfConsistent(
  result: PassageResult,
  full: string,
  context: string,
  options: { expectAnchorResolves?: boolean } = {}
): void {
  assert.ok(
    result.offset >= 0,
    context + ": offset " + result.offset + " is negative"
  );
  assert.ok(
    result.offset <= full.length,
    context + ": offset " + result.offset + " is past the end of " + full.length + " chars"
  );
  assert.ok(
    result.passage.length > 0,
    context + ": passage is empty, so containment cannot be evaluated"
  );

  assert.equal(
    result.content_length,
    full.length,
    context + ": content_length " + result.content_length + " != real length " + full.length
  );

  assert.equal(
    result.passage,
    full.slice(result.offset, result.offset + result.passage.length),
    context +
      ": passage is not the slice at offset " +
      result.offset +
      " -- offset and text disagree about where the window sits"
  );

  if (!result.highlights) return;

  // The phrase the builder anchors on is the longest quoted phrase that the
  // document actually contains. If none resolves, the highlights quote text
  // that is not in the document at all, which is a different defect and gets
  // its own message rather than a silent pass.
  const lowerFull = full.toLowerCase();
  const phrases = extractHighlightPhrases(result.highlights);
  assert.ok(
    phrases.length > 0,
    context + ": highlights decoded to no usable phrase, so containment cannot be checked"
  );

  const anchor = phrases.find((p) => lowerFull.includes(p.toLowerCase()));

  if (anchor === undefined) {
    // A quoted phrase absent from the document is the LEGITIMATE fallback: the
    // index matched a stemmed variant that the stored text does not contain
    // verbatim. There is nothing to contain, so the caller must opt out of the
    // strong property and assert the fallback separately. The entity bug is
    // still caught, because there the phrase IS in the document and only the
    // decoder failed -- so a caller that expects resolution gets a hard error,
    // and a caller that does not must prove the fallback anchored somewhere
    // sensible rather than at the head.
    if (options.expectAnchorResolves === false) return;
    assert.fail(
      context +
        ": highlights quote phrase(s) [" +
        phrases.join(" | ") +
        "] but NONE occur in the document text -- the anchor could not resolve and the window fell back to the head"
    );
  }

  assert.ok(
    result.passage.toLowerCase().includes((anchor as string).toLowerCase()),
    context +
      ": passage does not contain the phrase highlights quotes (" +
      JSON.stringify(anchor) +
      "). The caller sees the phrase in highlights and cannot find it in the window."
  );
}

function doc(content: string) {
  return { id: 1, title: "test", content };
}

// The apostrophe is the reason this defect existed. The whoosh highlighter emits
// &#x27; for it; a decoder that handles &#39; and &apos; but not &#x27; leaves the
// entity intact, the phrase never matches the stored text, and the window
// silently jumps to the head.
//
// WATCHED FAILING MATTERS HERE, and a first version of this test did not fail
// when the hex decoder was deleted. The reason is the weak-containment trap:
// extractHighlightPhrases splits the run on words shorter than four characters,
// so an undecoded entity still leaves the SHORT fragments ("given", "tent that
// evening") as candidate anchors, one of which resolves, and containment passes
// while the window sits on a fragment rather than on the hit. The assertions
// below therefore do not merely ask whether SOME quoted text is in the passage.
// They assert the DECODED PHRASE ITSELF, which can only pass when the entity was
// actually decoded.
test("a highlight containing an apostrophe decodes to the real phrase", () => {
  const plain =
    "The practitioner" + APOS + "s refuge name was given in the tent that evening.";

  for (const entity of ["&#x27;", "&#39;", "&apos;"]) {
    const encoded = plain.replace(APOS, entity);

    // The assertion targets the apostrophe word specifically, because
    // extractHighlightPhrases splits its output on words shorter than four
    // characters: "The", "was", "in", "the" all act as separators, so the
    // returned candidates are FRAGMENTS of the sentence, never the whole thing.
    // Asking for the whole sentence therefore fails for a reason unrelated to
    // decoding, which is what a first version of this test did.
    //
    // The token that CARRIES the entity is the only one whose spelling the
    // decoder can change, so its decoded form appearing in a candidate is
    // exactly the property the hex decoder provides. With the decoder removed
    // the entity survives verbatim and no candidate can match.
    const phrases = extractHighlightPhrases(encoded);
    const carrier = "practitioner" + APOS + "s";
    assert.ok(
      phrases.some((phrase) => phrase.includes(carrier)),
      "entity " +
        entity +
        " did not decode: no candidate contains " +
        JSON.stringify(carrier) +
        "\n  got:      " +
        JSON.stringify(phrases) +
        "\n  the entity survived decoding, so the phrase can never match the stored text"
    );
  }
});

test("a highlight containing an apostrophe anchors the window on the phrase", () => {
  const plain =
    "The practitioner" + APOS + "s refuge name was given in the tent that evening.";
  const full =
    "Preface material that has nothing to do with the query at all. ".repeat(20) +
    plain +
    " Trailing text after the hit, also irrelevant to the search.".repeat(20);

  const hit = full.indexOf(plain);
  assert.ok(hit > 0, "fixture is wrong: the phrase must not sit at the head");

  const window = 200;
  for (const entity of ["&#x27;", "&#39;", "&apos;"]) {
    // A phrase longer than half the window would be contained only partly, so
    // the whole-phrase assertion is scoped to the entity decoding here and the
    // oversize case gets its own test below.
    const anchored = plain.replace(APOS, entity);
    const highlights = "<em>" + anchored + "</em>";
    const result = buildSearchPassage(doc(full), ["refuge"], window, { score: 1, highlights });

    assertPassageIsSelfConsistent(result, full, "apostrophe as " + entity);

    // Covering the whole phrase needs window >= 2 * phrase length here, because
    // start is clamped to resolved - window/2. That holds for this fixture, so
    // a failure means the anchor landed somewhere else entirely.
    assert.ok(
      result.offset <= hit && hit + plain.length <= result.offset + result.passage.length,
      "entity " +
        entity +
        ": window [" +
        result.offset +
        ", " +
        (result.offset + result.passage.length) +
        ") does not cover the phrase [" +
        hit +
        ", " +
        (hit + plain.length) +
        ") -- the anchor did not resolve on the decoded phrase"
    );
  }
});

test("a highlight with markup only strips to the phrase, not to fragments", () => {
  const full =
    "Opening filler. ".repeat(40) +
    "The quarterly maintenance window opens on the first Monday. " +
    "Closing filler. ".repeat(40);
  const highlights = "<em>The quarterly maintenance window</em> opens on the first Monday.";

  const result = buildSearchPassage(doc(full), ["quarterly"], 200, { score: 1, highlights });
  assertPassageIsSelfConsistent(result, full, "markup highlight");
});

test("a highlight whose phrase is absent falls back honestly instead of lying", () => {
  // The index can match a stemmed variant the stored text does not contain
  // verbatim. When that happens no phrase resolves, and the builder must land on
  // the LONGEST query term rather than the first one -- otherwise an English
  // query anchors on an article at character 3 and the window is effectively at
  // the head.
  const full = "the " + "filler ".repeat(50) + "distinctive-term appears here at last. " + "tail ".repeat(50);
  const highlights = "<em>stemmed-variant-not-in-text</em>";

  const result = buildSearchPassage(doc(full), ["the", "distinctive-term"], 120, {
    score: 1,
    highlights,
  });

  // No quoted phrase resolves, so the helper checks only offset consistency --
  // which must still hold.
  assertPassageIsSelfConsistent(result, full, "unresolvable highlight", {
    expectAnchorResolves: false,
  });
  const hit = full.toLowerCase().indexOf("distinctive-term");
  assert.ok(
    result.offset <= hit && hit < result.offset + result.passage.length,
    "window [" +
      result.offset +
      ", " +
      (result.offset + result.passage.length) +
      ") does not cover the distinctive term at " +
      hit +
      " -- the fallback anchored on the shortest term instead of the most specific"
  );
});

// LIVE DEFECT PINNED -- reported RED, not xfail.
//
// buildPassage in search.ts widens the window end specifically so it CONTAINS
// the term it anchored on:
//
//   const end = Math.max(start + window, resolved + (found ? found.length : 0));
//
// buildSearchPassage in documents.ts does not widen:
//
//   const passage = full.slice(start, start + window);
//
// The two functions are documented as mirror images and are two views of the
// same search. With a highlighted phrase longer than window/2, the start is
// clamped so the window opens before the phrase and then STOPS INSIDE IT. The
// caller gets highlights quoting the whole phrase and a passage containing only
// the first half of it -- the same class of contradiction as the entity bug,
// reached by a different route.
//
// buildSearchPassage now widens its window end to contain whatever resolved the
// anchor, and it records that anchor length at the point of resolution rather
// than recomputing it from the query terms -- the query term and the highlight
// phrase are different strings, and widening by the wrong one is why this case
// used to fail. This test is the fix specification; it stays armed.
test("a highlight longer than half the window is still contained entirely", () => {
  const phrase =
    "the bodhisattva of compassion who hears the cries of the world and delays " +
    "her own liberation until every last being has walked through the gate";
  const full = "Filler before the passage. ".repeat(20) + phrase + ". " + "Filler after. ".repeat(20);

  // The window is deliberately SMALLER than the phrase, so start + window cannot
  // reach the end of it. This is the condition the defect needs: a phrase short
  // enough to fit the window is contained by luck, not by design.
  const window = 100;
  assert.ok(
    phrase.length > window,
    "fixture is wrong: the phrase must be longer than the window for this test to mean anything (phrase " +
      phrase.length +
      ", window " +
      window +
      ")"
  );

  const result = buildSearchPassage(doc(full), ["bodhisattva"], window, {
    score: 1,
    highlights: "<em>" + phrase + "</em>",
  });

  assertPassageIsSelfConsistent(result, full, "phrase longer than window");
  assert.ok(
    result.passage.includes(phrase),
    "passage stops inside the phrase the highlights quote: window opens at " +
      result.offset +
      " and ends at " +
      (result.offset + result.passage.length) +
      ", the phrase needs " +
      phrase.length +
      " chars. buildPassage in search.ts widens for exactly this case; buildSearchPassage does not."
  );
});

// A character reference above U+FFFF needs String.fromCodePoint, not
// fromCharCode: the latter takes UTF-16 code UNITS, so an astral codepoint
// (emoji, most rare CJK ext blocks) decodes to an empty string. The phrase then
// never matches the stored text, the anchor falls through to the document head,
// and the caller is handed a window that does not contain the passage the
// highlights quote -- the same silent failure the apostrophe defect produced,
// reached by a different character.
//
// Measured before the fix: both &#x1F600; and &#128512; decoded to "".
test("an astral-plane character reference decodes to the real character", () => {
  const grin = String.fromCodePoint(0x1f600); // 😀, well above U+FFFF

  assert.equal(
    decodeHighlightText("&#x1F600;"),
    grin,
    "hex reference above U+FFFF did not decode; fromCharCode truncates at the surrogate pair"
  );
  assert.equal(
    decodeHighlightText("&#128512;"),
    grin,
    "decimal reference above U+FFFF did not decode"
  );
  // A BMP character must keep working -- the fix must not break the common case.
  assert.equal(decodeHighlightText("&#x27;"), APOS);
  assert.equal(decodeHighlightText("&#233;"), String.fromCodePoint(0xe9));
});

test("an astral-plane highlight anchors the window on the real character", () => {
  const grin = String.fromCodePoint(0x1f600);
  const phrase = "the lama smiled " + grin + " and said nothing";
  const full =
    "Filler that precedes the hit and has nothing to do with it. ".repeat(20) +
    phrase +
    " Trailing filler after the hit.".repeat(20);
  const hit = full.indexOf(phrase);
  assert.ok(hit > 0, "fixture is wrong: the phrase must not sit at the head");

  const result = buildSearchPassage(doc(full), ["lama"], 200, {
    score: 1,
    highlights: "<em>the lama smiled &#x1F600; and said nothing</em>",
  });

  assertPassageIsSelfConsistent(result, full, "astral highlight");
  assert.ok(
    result.offset <= hit && hit + phrase.length <= result.offset + result.passage.length,
    "the window did not cover the phrase: the astral reference never decoded, so the anchor missed"
  );
});

// ---------------------------------------------------------------------------
// Findings from an automated review of this branch, each verified against real
// behaviour before being accepted. Every one is a claim the tool made that it
// could not honour.
// ---------------------------------------------------------------------------

test("an absent content field is reported as unavailable, not as empty text", () => {
  // Paperless omits `content` when paperless_filters.fields excludes it. The
  // old builder coerced null to "" and returned content_length 0, which reads
  // as a genuinely empty document -- and the caller had no way to tell.
  const result = buildSearchPassage({ id: 7, title: "unfetched" } as any, ["target"], 200);
  assert.equal(result.content_available, false, "absent content must be flagged");
  assert.equal(result.content_length, 0);
  assert.equal(result.passage, "");
});

test("fetched content is reported as available", () => {
  const result = buildSearchPassage(doc("a target here"), ["target"], 200);
  assert.equal(result.content_available, true);
  assert.equal(result.content_length, "a target here".length);
});

test("offsets survive characters whose lowercase form changes length", () => {
  // "\u0130" lowercases to TWO code points, so a position found in the lowered
  // copy overshoots the real match. Measured before the fix: with 300 of them
  // before the term, the offset came back 501 instead of ~201 and the returned
  // passage did not contain "target" at all.
  const prefix = "\u0130".repeat(300);
  assert.ok(
    prefix.toLowerCase().length !== prefix.length,
    "fixture is worthless if this character lowercases to the same length"
  );
  const full = prefix + " target " + "z".repeat(300);

  const result = buildSearchPassage(doc(full), ["target"], 200);

  assertPassageIsSelfConsistent(result, full, "lowercase-length change");
  assert.ok(
    result.passage.includes("target"),
    "the window missed the term: the offset was computed in the lowered copy, which is longer"
  );
});

test("a query whose own first character expands still finds the hit", () => {
  // The other half of the same Unicode hazard, and the one a per-character fold
  // reintroduces.
  //
  // "\u0130stanbul".toLowerCase() is "i\u0307stanbul" -- the FIRST character
  // becomes two code points. A matcher that compares one folded character at a
  // time therefore never matches a stored "\u0130STANBUL", whose first folded
  // character is the single "i" plus a combining dot taken as one unit. The
  // window then falls back to the document head.
  //
  // Measured on this branch before the newline: the whole-string lookup the
  // base branch ships found this hit at offset 1000; the per-character fold
  // introduced here returned offset 0 and a passage that did not contain the
  // term at all. Both directions are pinned -- this test and the
  // length-changing-prefix test above -- because fixing either one alone
  // reintroduces the other.
  const term = "\u0130stanbul";
  const prefix = "x".repeat(1000);
  const full = prefix + "\u0130STANBUL" + " tail ".padEnd(300, "y");

  assert.ok(
    term.toLowerCase().length !== term.length,
    "fixture is worthless if this term lowercases to the same length"
  );

  const result = buildSearchPassage(doc(full), [term], 200);

  // `offset` is where the PASSAGE starts, not where the term starts -- a hit at
  // 1000 is centred, so the window legitimately opens near 900. What the fix
  // guarantees is that the offset indexes the ORIGINAL string (so the slice is
  // coherent) and that the window actually contains the hit. Before the fix the
  // passage was the document HEAD, which satisfies neither.
  assertPassageIsSelfConsistent(result, full, "expansion-initial term");
  assert.ok(
    result.passage.includes("\u0130STANBUL"),
    "the window missed an expansion-initial term; it fell back to the document head. " +
      "offset=" +
      result.offset +
      " passage starts: " +
      JSON.stringify(result.passage.slice(0, 40))
  );
  // The hit must be at a plausible position for a centred window, NOT at the
  // document head -- that was the exact failure this pins.
  assert.ok(
    result.offset > 500,
    "the window opened at the document head instead of around the hit: offset=" + result.offset
  );
});

test("a fitting anchor does not push the passage past the requested window", () => {
  // A 150-char phrase fits inside window=200. Centring naively at 1000 and then
  // widening right to contain it returned 250 chars -- a caller who asked for
  // 200 got 200 plus however much overflow the anchor needed.
  const phrase = "p".repeat(150);
  const full = "x".repeat(1000) + phrase + "y".repeat(500);

  const result = buildSearchPassage(doc(full), ["pppp"], 200, {
    score: 1,
    highlights: "<em>" + phrase + "</em>",
  });

  assert.ok(
    result.passage.length <= 200,
    "requested 200, got " + result.passage.length + "; a fitting anchor must be moved into the window, not grow it"
  );
  assert.ok(result.passage.includes(phrase), "the overflow was removed by dropping the anchor");
  assertPassageIsSelfConsistent(result, full, "fitting anchor");
});

test("an anchor longer than the window is still returned whole", () => {
  // The deliberate exception: a phrase that cannot fit must not be truncated,
  // because the highlights field quotes it in full and a passage that stops
  // mid-phrase is the containment defect this builder exists to prevent.
  const phrase = "q".repeat(400);
  const full = "x".repeat(200) + phrase + "y".repeat(200);

  const result = buildSearchPassage(doc(full), ["qqqq"], 200, {
    score: 1,
    highlights: "<em>" + phrase + "</em>",
  });

  assert.ok(result.passage.includes(phrase), "an over-long anchor was truncated");
  assert.ok(result.passage.length > 200, "this case is expected to exceed the window");
});
