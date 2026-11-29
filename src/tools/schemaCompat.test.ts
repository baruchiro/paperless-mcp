import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { createMcpServer } from "../server";

// Strict MCP clients and gateways reject an array-valued `type` and silently drop
// the whole tool (#138). A JSON Schema converter reaches that form by collapsing a
// union of unchecked primitives: `zod-to-json-schema` (the zod v3 path) always does
// it, and zod's own converter did it again from 4.5.0 on. The tools are only free
// of it because the server is on the zod v4 path with zod pinned to 4.4.x, so this
// walks every advertised schema rather than a field list: bumping that pin, moving
// off zod v4, or adding a construct that reintroduces the form fails here.

// A draft-07 `$schema` dialect label anywhere in an advertised schema makes
// 2020-12-only clients (Claude Code / Claude Desktop) silently drop the whole
// tool (#170). The SDK's zod->JSON-Schema conversion stamps it, so createMcpServer
// strips it from the tools/list response; this walks every advertised schema to
// prove none survives and fails if the strip ever regresses.
/** Returns the path of every `$schema` key found anywhere under `node`. */
function schemaDialectKeys(node: unknown, path = ""): string[] {
  if (Array.isArray(node)) {
    return node.flatMap((item, i) => schemaDialectKeys(item, `${path}[${i}]`));
  }
  if (!node || typeof node !== "object") {
    return [];
  }
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    key === "$schema"
      ? [`${path}.$schema = ${JSON.stringify(value)}`]
      : schemaDialectKeys(value, `${path}.${key}`)
  );
}

/** Returns the path of every array-valued `type` found anywhere under `node`. */
function arrayFormTypes(node: unknown, path = ""): string[] {
  if (Array.isArray(node)) {
    return node.flatMap((item, i) => arrayFormTypes(item, `${path}[${i}]`));
  }
  if (!node || typeof node !== "object") {
    return [];
  }
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    key === "type" && Array.isArray(value)
      ? [`${path}.type = ${JSON.stringify(value)}`]
      : arrayFormTypes(value, `${path}.${key}`)
  );
}

// No production tool declares an `outputSchema` yet, but the SDK converts it the
// same way as `inputSchema` (stamping the draft-07 `$schema`), so register a
// fixture tool that has one. Without it the outputSchema checks below would pass
// vacuously.
const OUTPUT_SCHEMA_FIXTURE = "schema_compat_output_fixture";

/** Lists every tool the server advertises over a real client/server round trip. */
async function listAdvertisedTools() {
  const server = createMcpServer({
    baseUrl: "http://paperless.test",
    token: "test-token",
    version: "0.0.0-test",
    publicUrl: "http://paperless.test",
  });
  server.registerTool(
    OUTPUT_SCHEMA_FIXTURE,
    {
      description: "Test-only tool with an outputSchema",
      inputSchema: { id: z.number() },
      outputSchema: { name: z.string(), tags: z.array(z.number()).optional() },
    },
    async () => ({
      content: [],
      structuredContent: { name: "fixture" },
    })
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "schema-compat-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    return tools;
  } finally {
    await client.close();
    await server.close();
  }
}

/** Applies `check` to both advertised schemas of every tool, labelling each hit. */
function findInSchemas(
  tools: Awaited<ReturnType<typeof listAdvertisedTools>>,
  check: (node: unknown, path?: string) => string[]
): string[] {
  return tools
    .flatMap((tool) => [
      ...check(tool.inputSchema).map((hit) => `${tool.name} inputSchema${hit}`),
      ...check(tool.outputSchema).map((hit) => `${tool.name} outputSchema${hit}`),
    ])
    .sort();
}

test("the outputSchema fixture is advertised", async () => {
  const tools = await listAdvertisedTools();
  const fixture = tools.find((tool) => tool.name === OUTPUT_SCHEMA_FIXTURE);
  assert.ok(fixture, "fixture tool missing from tools/list");
  assert.equal(fixture.outputSchema?.type, "object");
  assert.ok(fixture.outputSchema?.properties?.name, "outputSchema lost its properties");
});

test("no tool advertises a draft-07 `$schema` dialect (#170)", async () => {
  const tools = await listAdvertisedTools();
  assert.deepEqual(findInSchemas(tools, schemaDialectKeys), []);
});

test("no tool advertises an array-form `type` (#138)", async () => {
  const tools = await listAdvertisedTools();
  assert.deepEqual(findInSchemas(tools, arrayFormTypes), []);
});
