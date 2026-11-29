import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../server";

// A client that gates tool calls on readOnlyHint/destructiveHint has to treat
// an unannotated tool as a write.

const HINTS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
] as const;

test("every tool advertises annotation hints a client can gate on", async () => {
  const server = createMcpServer({
    baseUrl: "http://paperless.test",
    token: "test-token",
    version: "0.0.0-test",
    publicUrl: "http://paperless.test",
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "annotations-test", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  try {
    const { tools } = await client.listTools();
    assert.ok(tools.length > 0, "server advertised no tools");

    const missingHints = tools
      .filter((tool) =>
        HINTS.some((hint) => typeof tool.annotations?.[hint] !== "boolean")
      )
      .map((tool) => tool.name)
      .sort();
    assert.deepEqual(missingHints, []);

    const understated = tools
      .filter(
        ({ name }) =>
          name.startsWith("delete_") || name.startsWith("bulk_edit_")
      )
      .filter(
        ({ annotations }) =>
          annotations?.readOnlyHint !== false ||
          annotations?.destructiveHint !== true
      )
      .map((tool) => tool.name)
      .sort();
    assert.deepEqual(understated, []);
  } finally {
    await client.close();
    await server.close();
  }
});
