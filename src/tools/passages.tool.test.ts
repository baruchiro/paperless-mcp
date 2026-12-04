import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { PaperlessAPI } from "../api/PaperlessAPI";
import { Document } from "../api/types";
import { registerDocumentTools } from "./documents";
import { createDocument } from "../test/mocks/paperlessApi";

/**
 * Tool-level coverage for search_passages and content_length.
 *
 * These drive a real MCP client through the registered server rather than
 * calling the extraction helpers directly, because the property that matters
 * at this level is that the tool is REGISTERED and that its arguments reach
 * the API. A unit test on buildSearchPassage cannot see a registration that
 * was never added or a page_size that never made it into the query string.
 *
 * Ported from the fork's boundedContent.test.ts, scoped to the additive half.
 */

function parseToolText(result: CallToolResult): any {
  const item = result.content?.[0];
  if (!item || item.type !== "text") {
    throw new Error("Expected text tool response");
  }
  try {
    return JSON.parse(item.text);
  } catch {
    return { error: item.text };
  }
}

class TestTransport {
  peer?: TestTransport;
  onmessage?: (message: unknown) => void;
  onclose?: () => void;
  async start(): Promise<void> {}
  async send(message: unknown): Promise<void> {
    this.peer?.onmessage?.(message);
  }
  async close(): Promise<void> {
    this.onclose?.();
  }
}

function createTransportPair() {
  const clientTransport = new TestTransport();
  const serverTransport = new TestTransport();
  clientTransport.peer = serverTransport;
  serverTransport.peer = clientTransport;
  return { clientTransport, serverTransport };
}

interface RecordingApi {
  api: PaperlessAPI;
  getDocumentCalls: number[];
  getDocumentsQueries: string[];
  document: Document;
  documentsResponse: {
    count: number;
    next: null;
    previous: null;
    all: number[];
    results: Document[];
  };
}

function createSearchApi(
  document: Document,
  extraResults: Document[] = []
): RecordingApi {
  const results = [document, ...extraResults];
  const recording = {
    getDocumentCalls: [] as number[],
    getDocumentsQueries: [] as string[],
    document,
    documentsResponse: {
      count: results.length,
      next: null,
      previous: null,
      all: results.map((d) => d.id),
      results,
    },
  };
  const api = {
    getDocument: async (id: number) => {
      recording.getDocumentCalls.push(id);
      return document;
    },
    getDocuments: async (query: string) => {
      recording.getDocumentsQueries.push(query);
      return recording.documentsResponse;
    },
    getCorrespondents: async () => ({ results: [] }),
    getDocumentTypes: async () => ({ results: [] }),
    getTags: async () => ({ results: [] }),
    getCustomFields: async () => ({ results: [] }),
  } as unknown as PaperlessAPI;
  return { ...recording, api };
}

async function withDocumentClient(
  api: PaperlessAPI,
  run: (client: Client) => Promise<void>
) {
  const server = new McpServer({
    name: "paperless-passages-test",
    version: "1.0.0",
  });
  registerDocumentTools(server, api);
  const client = new Client({
    name: "paperless-passages-test-client",
    version: "1.0.0",
  });
  const { clientTransport, serverTransport } = createTransportPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

describe("search_passages", () => {
  test("returns bounded passages per hit, never full content", async () => {
    const hit = createDocument({
      id: 1,
      title: "Hayes",
      content: `${"q".repeat(2000)} kuji training ${"q".repeat(2000)}`,
      __search_hit__: { score: 9.5, highlights: "<b>kuji</b>", note_highlights: "", rank: 1 },
    });
    const other = createDocument({
      id: 2,
      title: "Other",
      content: `${"w".repeat(2000)} kuji reference ${"w".repeat(2000)}`,
      __search_hit__: { score: 4.5, highlights: "<b>kuji</b> ref", note_highlights: "", rank: 2 },
    });
    const { api, getDocumentsQueries } = createSearchApi(hit, [other]);
    await withDocumentClient(api, async (client) => {
      const result = (await client.callTool({
        name: "search_passages",
        arguments: { query: "kuji" },
      })) as CallToolResult;
      assert.ok(!result.isError, parseToolText(result)?.error);
      const parsed = parseToolText(result);
      assert.equal(parsed.query, "kuji");
      assert.equal(parsed.total_hits, 2);
      assert.equal(parsed.passages.length, 2);
      for (const passage of parsed.passages) {
        assert.ok(passage.passage.length <= 800);
        assert.ok(typeof passage.content_length === "number");
        assert.ok(typeof passage.offset === "number");
      }
      const first = parsed.passages[0];
      assert.ok(first.passage.includes("kuji"));
      assert.equal(first.score, 9.5);
      assert.equal(first.highlights, "<b>kuji</b>");
    });
    assert.equal(getDocumentsQueries.length, 1);
    assert.match(getDocumentsQueries[0], /query=kuji/);
  });

  test("caps passages at max_passages and the total hit count", async () => {
    const hit = createDocument({
      content: `${"e".repeat(500)} target text ${"e".repeat(500)}`,
      __search_hit__: { score: 1, highlights: "", note_highlights: "", rank: 1 },
    });
    const extras = [2, 3, 4, 5, 6, 7, 8].map((id) =>
      createDocument({
        id,
        content: `filler ${id}`,
        __search_hit__: { score: id, highlights: "", note_highlights: "", rank: id },
      })
    );
    const { api } = createSearchApi(hit, extras);
    await withDocumentClient(api, async (client) => {
      const result = (await client.callTool({
        name: "search_passages",
        arguments: { query: "target", max_passages: 3 },
      })) as CallToolResult;
      const parsed = parseToolText(result);
      assert.equal(parsed.total_hits, 8);
      assert.equal(parsed.passages.length, 3);
    });
  });

  test("caps the fetch at max_passages unless page_size is explicit", async () => {
    const hit = createDocument({
      content: `${"f".repeat(300)} findme ${"f".repeat(300)}`,
      __search_hit__: { score: 1, highlights: "", note_highlights: "", rank: 1 },
    });
    const { api, getDocumentsQueries } = createSearchApi(hit);
    await withDocumentClient(api, async (client) => {
      const result = (await client.callTool({
        name: "search_passages",
        arguments: { query: "findme", max_passages: 2 },
      })) as CallToolResult;
      assert.ok(!result.isError, parseToolText(result)?.error);
      assert.match(getDocumentsQueries[0], /page_size=2/);
    });
  });

  test("an explicit page_size overrides the passage cap", async () => {
    const hit = createDocument({
      content: `${"g".repeat(300)} findme ${"g".repeat(300)}`,
      __search_hit__: { score: 1, highlights: "", note_highlights: "", rank: 1 },
    });
    const { api, getDocumentsQueries } = createSearchApi(hit);
    await withDocumentClient(api, async (client) => {
      const result = (await client.callTool({
        name: "search_passages",
        arguments: { query: "findme", page_size: 10 },
      })) as CallToolResult;
      assert.ok(!result.isError, parseToolText(result)?.error);
      assert.match(getDocumentsQueries[0], /page_size=10/);
    });
  });

  test("rejects a window outside the supported range", async () => {
    const { api } = createSearchApi(createDocument({ content: "x" }));
    await withDocumentClient(api, async (client) => {
      const result = (await client.callTool({
        name: "search_passages",
        arguments: { query: "x", window: 50 },
      })) as CallToolResult;
      assert.ok(result.isError, "expected the window validation error");
    });
  });

  test("caps max_passages at five, the contract issue #158 states", async () => {
    const hit = createDocument({
      content: `${"a".repeat(300)} target ${"a".repeat(300)}`,
      __search_hit__: { score: 1, highlights: "", note_highlights: "", rank: 1 },
    });
    const { api } = createSearchApi(hit);
    await withDocumentClient(api, async (client) => {
      const result = (await client.callTool({
        name: "search_passages",
        arguments: { query: "target", max_passages: 20 },
      })) as CallToolResult;
      assert.ok(
        result.isError,
        "max_passages=20 was accepted; the spec says max 5 and the schema must refuse anything above it"
      );
    });
  });

  test("does not inject a page_size that collides with paperless_filters.page_size", async () => {
    // Passing page_size only through paperless_filters used to get a first-class
    // page_size injected beside it, and buildDocumentQueryString threw
    // "Duplicate filter 'page_size'" before any request was made.
    const hit = createDocument({
      content: `${"b".repeat(300)} target ${"b".repeat(300)}`,
      __search_hit__: { score: 1, highlights: "", note_highlights: "", rank: 1 },
    });
    const { api, getDocumentsQueries } = createSearchApi(hit);
    await withDocumentClient(api, async (client) => {
      const result = (await client.callTool({
        name: "search_passages",
        arguments: { query: "target", paperless_filters: { page_size: 2 } },
      })) as CallToolResult;
      assert.ok(
        !result.isError,
        "passing page_size through paperless_filters alone must not error: " +
          parseToolText(result)?.error
      );
      assert.equal(getDocumentsQueries.length, 1, "the request should have gone out");
      assert.match(getDocumentsQueries[0], /page_size=2/);
    });
  });

  test("rejects a fields filter that omits content instead of returning empty passages", async () => {
    const hit = createDocument({
      content: `${"c".repeat(300)} target ${"c".repeat(300)}`,
      __search_hit__: { score: 1, highlights: "", note_highlights: "", rank: 1 },
    });
    const { api } = createSearchApi(hit);
    await withDocumentClient(api, async (client) => {
      const result = (await client.callTool({
        name: "search_passages",
        arguments: { query: "target", paperless_filters: { fields: ["id", "title"] } },
      })) as CallToolResult;
      assert.ok(
        result.isError,
        "a fields filter without content silently yields empty passages; it must be refused"
      );
      const text = JSON.stringify(parseToolText(result));
      assert.match(
        text,
        /content/,
        "the error should name the missing field so the caller can fix it: " + text
      );
    });
  });

  test("accepts a structured custom_field_query like query_documents does", async () => {
    const hit = createDocument({
      content: `${"d".repeat(300)} target ${"d".repeat(300)}`,
      __search_hit__: { score: 1, highlights: "", note_highlights: "", rank: 1 },
    });
    const { api, getDocumentsQueries } = createSearchApi(hit);
    await withDocumentClient(api, async (client) => {
      const result = (await client.callTool({
        name: "search_passages",
        // The schema is customFieldQuerySchema -- a structured ARRAY, not the
        // JSON string that query_documents ALSO accepts alongside it.
        arguments: { query: "target", custom_field_query: ["Status", "exact", "Paid"] },
      })) as CallToolResult;
      assert.ok(
        !result.isError,
        "custom_field_query was not accepted: " + parseToolText(result)?.error
      );
      assert.equal(getDocumentsQueries.length, 1);
      // Asserting only "no error + a request happened" would pass whether or not
      // the filter is carried -- the request goes out either way. The property
      // that matters is that it REACHES the query string.
      assert.match(
        getDocumentsQueries[0],
        /custom_field_query/,
        "custom_field_query was accepted but never sent: " + getDocumentsQueries[0]
      );
    });
  });
});
