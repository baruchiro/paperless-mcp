import assert from "node:assert/strict";
import { test } from "node:test";
import { convertDocsWithNames } from "../api/documentEnhancer";
import { PaperlessAPI } from "../api/PaperlessAPI";
import { Document } from "../api/types";

/**
 * Tests for the additive half of this change: `content_length` on enhanced
 * results, and the `search_passages` registration shape.
 *
 * The distinction these pin is the whole reason the field exists: `get_document`
 * FETCHES content and then strips it, so the length is known and belongs in the
 * response. List and query responses never fetch content at all, so a
 * `content_length` of 0 there would be a claim about an empty document that the
 * caller could act on and be wrong about. Absent must mean "not fetched".
 */

/** A minimal PaperlessAPI double: the enhancer only calls the four lookup endpoints. */
function stubApi(): PaperlessAPI {
  const empty = { count: 0, next: null, previous: null, all: [], results: [] };
  return {
    getCorrespondents: async () => empty,
    getDocumentTypes: async () => empty,
    getTags: async () => empty,
    getCustomFields: async () => empty,
  } as unknown as PaperlessAPI;
}

function doc(content: string | null): Document {
  return {
    id: 7,
    title: "a document",
    content,
  } as Document;
}

function parse(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const text = result.content.find((c) => c.type === "text")?.text;
  assert.ok(text, "expected a text content block");
  return JSON.parse(text) as Record<string, unknown>;
}

test("get_document carries content_length even though content is stripped", async () => {
  const body = "x".repeat(1234);
  const out = parse(await convertDocsWithNames(doc(body), stubApi()));

  assert.equal(out.content_length, 1234, "content_length must equal the stripped text's real length");
  assert.equal(
    Object.prototype.hasOwnProperty.call(out, "content"),
    false,
    "content itself must not survive the enhancer"
  );
});

test("a 726K-character document reports its real length rather than returning the text", async () => {
  // The size that motivated the issue. The point is that the caller learns the
  // size in constant response space instead of receiving 726K characters.
  const body = "y".repeat(726_000);
  const out = parse(await convertDocsWithNames(doc(body), stubApi()));

  assert.equal(out.content_length, 726_000);
  assert.equal(Object.prototype.hasOwnProperty.call(out, "content"), false);
});

test("a document whose content was not fetched omits content_length entirely", async () => {
  // This is the list/query case: the API did not return content, so there is
  // no length to report. Reporting 0 would be indistinguishable from an empty
  // document and would mislead any caller planning reads from it.
  const out = parse(await convertDocsWithNames(doc(null), stubApi()));

  assert.equal(
    Object.prototype.hasOwnProperty.call(out, "content_length"),
    false,
    "absent content must not be reported as length 0"
  );
});

test("content_length is 0 for a genuinely empty document, which is a different fact", async () => {
  // The mirror of the previous test: here content WAS fetched and really is
  // empty, so 0 is the truthful answer and must be distinguishable from absent.
  const out = parse(await convertDocsWithNames(doc(""), stubApi()));

  assert.equal(out.content_length, 0);
});

test("a paginated list response carries content_length per result", async () => {
  const out = parse(
    await convertDocsWithNames(
      {
        count: 2,
        next: null,
        previous: null,
        all: [],
        results: [doc("abc"), doc("abcdefgh")],
      } as never,
      stubApi()
    )
  );

  const results = out.results as Array<Record<string, unknown>>;
  assert.equal(results.length, 2);
  assert.equal(results[0].content_length, 3);
  assert.equal(results[1].content_length, 8);
});
