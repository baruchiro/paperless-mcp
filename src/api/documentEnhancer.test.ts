import assert from "node:assert/strict";
import { test } from "node:test";
import { CallToolResult } from "@modelcontextprotocol/sdk/types";
import { convertDocsWithNames } from "./documentEnhancer";
import { DocumentsResponse } from "./types";
import { createDocument, createPaperlessApiMock } from "../test/mocks/paperlessApi";

const LARGE_DOCUMENT_COUNT = 709;
const MAX_RESPONSE_SIZE_BYTES = 2000;

function getTextContent(result: CallToolResult): string {
  const item = result.content?.[0];
  if (!item || item.type !== "text") {
    throw new Error("Expected text content");
  }
  return item.text;
}

test("convertDocsWithNames omits `all` and keeps paginated JSON shape", async () => {
  const docsResponse: DocumentsResponse = {
    count: 2,
    next: null,
    previous: null,
    all: [1, 2],
    results: [createDocument(), createDocument({ id: 2, title: "Document 2" })],
  };

  const result = await convertDocsWithNames(docsResponse, createPaperlessApiMock());
  const parsed = JSON.parse(getTextContent(result));

  assert.ok(!("all" in parsed));
  assert.deepEqual(parsed.results.map((doc: { id: number }) => doc.id), [1, 2]);
  assert.ok(!("content" in parsed.results[0]));
});

test("convertDocsWithNames keeps responses small when source has large `all` arrays", async () => {
  const docsResponse: DocumentsResponse = {
    count: LARGE_DOCUMENT_COUNT,
    next: "http://localhost:8000/api/documents/?page=2",
    previous: null,
    all: Array.from({ length: LARGE_DOCUMENT_COUNT }, (_, index) => index + 1),
    results: [
      createDocument({
        id: 123,
        title: "Large all payload case",
        content: "x".repeat(2700),
      }),
    ],
  };

  const result = await convertDocsWithNames(docsResponse, createPaperlessApiMock());
  const responseText = getTextContent(result);

  assert.ok(responseText.length < MAX_RESPONSE_SIZE_BYTES);
  const parsed = JSON.parse(responseText);
  assert.ok(!("all" in parsed));
  assert.ok(!("content" in parsed.results[0]));
});

// ---------------------------------------------------------------------------
// content_length -- the field this branch adds, and the claim it makes.
//
// The claim is narrow and easy to get wrong in BOTH directions, so both are
// pinned here:
//
//   * a response that CARRIED content reports its real length, regardless of
//     which endpoint produced it. Paperless returns content on list and query
//     responses too, so "only get_document carries the field" is false --
//     measured against a live 2,952-document corpus, a list response returned
//     content of 106,833 characters.
//   * a response that did NOT carry content omits the field entirely. Reporting
//     0 would claim an empty document, and a caller would act on it.
// ---------------------------------------------------------------------------

test("content_length reports the real length on a list-shaped response", async () => {
  const content = "x".repeat(1234);
  const docsResponse: DocumentsResponse = {
    count: 1,
    next: null,
    previous: null,
    all: [1],
    results: [createDocument({ id: 1, title: "Listed", content })],
  };

  const result = await convertDocsWithNames(docsResponse, createPaperlessApiMock());
  const parsed = JSON.parse(getTextContent(result));
  const doc0 = parsed.results[0];

  assert.equal(doc0.content_length, content.length);
  // The text itself is still stripped -- content_length is the substitute.
  assert.ok(!("content" in doc0), "the enhancer must still strip content");
  assert.equal(typeof doc0.content_length, "number");
});

test("content_length is ABSENT, not zero, when the response carried no content", async () => {
  // This is the `paperless_filters.fields` case: Paperless is asked for a
  // field subset that excludes content, so the response has no text to measure.
  const docsResponse: DocumentsResponse = {
    count: 1,
    next: null,
    previous: null,
    all: [1],
    results: [createDocument({ id: 1, title: "Unfetched", content: undefined })],
  };

  const result = await convertDocsWithNames(docsResponse, createPaperlessApiMock());
  const parsed = JSON.parse(getTextContent(result));
  const doc0 = parsed.results[0];

  assert.ok(
    !("content_length" in doc0),
    "an unfetched document must omit content_length rather than reporting 0: " +
      JSON.stringify(doc0)
  );
});

test("convertDocsWithNames returns paginated JSON for empty multi-document results", async () => {
  const docsResponse: DocumentsResponse = {
    count: 0,
    next: null,
    previous: null,
    all: [],
    results: [],
  };

  const result = await convertDocsWithNames(docsResponse, createPaperlessApiMock());
  const parsed = JSON.parse(getTextContent(result));

  assert.deepEqual(parsed, {
    count: 0,
    next: null,
    previous: null,
    results: [],
  });
});
