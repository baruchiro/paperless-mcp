import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, ChildProcess } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { connectMcpClient, parseToolText, ToolResult } from "./client";
import { waitForDocumentTag } from "./waitForDocumentTag";

const PAPERLESS_URL = process.env.PAPERLESS_URL ?? "http://localhost:8000";
const PAPERLESS_TOKEN = process.env.PAPERLESS_TOKEN ?? "";
const MCP_PORT = process.env.MCP_PORT ?? "3001";
const MCP_URL = process.env.MCP_URL ?? `http://localhost:${MCP_PORT}/mcp`;

const RUN_TAG = `e2e-tag-${Date.now()}`;
const RUN_CORRESPONDENT = `E2E Corp ${Date.now()}`;
const RUN_DOCUMENT_TYPE = `E2E Type ${Date.now()}`;
const RUN_DOCUMENT_TITLE = `E2E Document ${Date.now()}`;
const RUN_SELECT_FIELD = `E2E Select ${Date.now()}`;
const RUN_CUSTOM_FIELD = `e2e_cf_${Date.now()}`;
const RUN_CUSTOM_FIELD_VALUE = `cf-value-${Date.now()}`;
// archive_serial_number is a Paperless PositiveIntegerField, stored as a signed
// 32-bit PostgreSQL integer (max 2147483647). Derive an in-range value from the
// run timestamp so the CLI and Docker passes use distinct ASNs; modulo by the
// int4 max keeps it from overflowing the column.
const RUN_ASN = Date.now() % 2147483647;

// Paperless rejects duplicate uploads by checksum. When the same suite runs
// twice against one Paperless instance (e.g. CLI then Docker in one CI job),
// a constant PDF body would silently fail the second time as a duplicate.
// Append the per-run title as a trailing PDF comment so the checksum differs.
const MINIMAL_PDF = Buffer.concat([
  Buffer.from(
    "%PDF-1.4\n" +
      "1 0 obj\n<</Type /Catalog /Pages 2 0 R>>\nendobj\n" +
      "2 0 obj\n<</Type /Pages /Kids [3 0 R] /Count 1>>\nendobj\n" +
      "3 0 obj\n<</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]>>\nendobj\n" +
      "xref\n0 4\n" +
      "0000000000 65535 f \n" +
      "0000000009 00000 n \n" +
      "0000000056 00000 n \n" +
      "0000000111 00000 n \n" +
      "trailer\n<</Size 4 /Root 1 0 R>>\n" +
      "startxref\n180\n%%EOF\n"
  ),
  Buffer.from(`%${RUN_DOCUMENT_TITLE}\n`),
]);

let mcpProcess: ChildProcess | undefined;
let client: Client;

const state: {
  tagId?: number;
  correspondentId?: number;
  documentTypeId?: number;
  documentId?: number;
  customFieldId?: number;
  selectFieldId?: number;
  selectOptionLabel?: string;
  selectOptionValue?: string | number;
  mailAccountId?: number;
  mailRuleId?: number;
} = {};

const RUN_MAIL_ACCOUNT = `E2E Mail Account ${Date.now()}`;
const RUN_MAIL_RULE = `E2E Mail Rule ${Date.now()}`;

// Mail rules require an existing mail account, and this PR intentionally does
// not expose a create_mail_account tool. Provision the account directly via the
// Paperless REST API so the rule CRUD tools have something real to point at.
async function createMailAccount(name: string): Promise<number> {
  const res = await fetch(`${PAPERLESS_URL}/api/mail_accounts/`, {
    method: "POST",
    headers: {
      Authorization: `Token ${PAPERLESS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name,
      imap_server: "imap.example.invalid",
      imap_port: 993,
      imap_security: 2, // SSL
      username: "e2e-user",
      password: "e2e-password",
    }),
  });
  if (!res.ok) {
    throw new Error(
      `Failed to create mail account: ${res.status} ${await res.text()}`
    );
  }
  const account = (await res.json()) as { id: number };
  return account.id;
}

async function deleteMailAccount(id: number): Promise<void> {
  await fetch(`${PAPERLESS_URL}/api/mail_accounts/${id}/`, {
    method: "DELETE",
    headers: { Authorization: `Token ${PAPERLESS_TOKEN}` },
  });
}

async function deleteCustomFieldDirect(id: number): Promise<void> {
  await fetch(`${PAPERLESS_URL}/api/custom_fields/${id}/`, {
    method: "DELETE",
    headers: { Authorization: `Token ${PAPERLESS_TOKEN}` },
  });
}

async function waitForMcp(url: string, maxAttempts = 30): Promise<void> {
  const base = url.replace(/\/mcp$/, "");
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await fetch(base + "/mcp", { method: "GET" });
      if (res.status === 405) return;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("MCP server did not start in time");
}

function startMcpServer(): ChildProcess {
  const proc = spawn(
    "node",
    [
      "build/index.js",
      "--http",
      "--port",
      MCP_PORT,
      "--baseUrl",
      PAPERLESS_URL,
      "--token",
      PAPERLESS_TOKEN,
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  proc.stderr?.on("data", (d) => process.stderr.write(d));
  return proc;
}

function errorText(result: ToolResult): string {
  return result.content.find((c) => c.type === "text")?.text ?? "(no text content)";
}

function assertOk(result: ToolResult, label: string): void {
  assert.ok(
    !result.isError,
    `${label} returned isError=true: ${errorText(result)}`
  );
}

before(async () => {
  try {
    assert.ok(PAPERLESS_TOKEN, "PAPERLESS_TOKEN env var is required");

    if (!process.env.MCP_URL) {
      mcpProcess = startMcpServer();
      await waitForMcp(MCP_URL);
    }

    client = await connectMcpClient(MCP_URL, PAPERLESS_TOKEN);
    console.log("MCP client connected; running scenario...");
  } catch (err) {
    console.error(
      "BEFORE HOOK FAILED:",
      err instanceof Error ? err.stack : String(err)
    );
    throw err;
  }
});

after(async () => {
  if (state.mailAccountId !== undefined) {
    try {
      await deleteMailAccount(state.mailAccountId);
    } catch (err) {
      console.error("Failed to clean up mail account:", err);
    }
  }
  for (const fieldId of [state.customFieldId, state.selectFieldId]) {
    if (fieldId !== undefined) {
      try {
        await deleteCustomFieldDirect(fieldId);
      } catch (err) {
        console.error("Failed to clean up custom field:", err);
      }
    }
  }
  await client?.close?.();
  mcpProcess?.kill("SIGTERM");
});

describe("Paperless MCP E2E scenario", () => {
  it("tag can be created and updated without resending its name", async () => {
    const result = (await client.callTool({
      name: "create_tag",
      arguments: { name: RUN_TAG },
    })) as ToolResult;
    assertOk(result, "create_tag");
    const tag = parseToolText(result) as { id: number; name: string };
    assert.ok(typeof tag.id === "number", `tag.id should be a number, got ${JSON.stringify(tag)}`);
    assert.strictEqual(tag.name, RUN_TAG);
    state.tagId = tag.id;
    const updated = await client.callTool({
      name: "update_tag",
      arguments: { id: tag.id, match: "partial-update", matching_algorithm: 1 },
    }) as ToolResult;
    assertOk(updated, "update_tag without name");
    const partial = parseToolText(updated) as { name: string; match: string };
    assert.equal(partial.name, RUN_TAG);
    assert.equal(partial.match, "partial-update");
  });

  it("correspondent can be created and updated without resending its name", async () => {
    const result = (await client.callTool({
      name: "create_correspondent",
      arguments: { name: RUN_CORRESPONDENT },
    })) as ToolResult;
    assertOk(result, "create_correspondent");
    const correspondent = parseToolText(result) as { id: number; name: string };
    assert.ok(typeof correspondent.id === "number");
    assert.strictEqual(correspondent.name, RUN_CORRESPONDENT);
    state.correspondentId = correspondent.id;
    const updated = await client.callTool({
      name: "update_correspondent",
      arguments: { id: correspondent.id, match: "partial-update", matching_algorithm: 1 },
    }) as ToolResult;
    assertOk(updated, "update_correspondent without name");
    const partial = parseToolText(updated) as { name: string; match: string };
    assert.equal(partial.name, RUN_CORRESPONDENT);
    assert.equal(partial.match, "partial-update");
  });

  it("document_type can be created and updated without resending its name", async () => {
    const result = (await client.callTool({
      name: "create_document_type",
      arguments: { name: RUN_DOCUMENT_TYPE },
    })) as ToolResult;
    assertOk(result, "create_document_type");
    const docType = parseToolText(result) as { id: number; name: string };
    assert.ok(typeof docType.id === "number");
    assert.strictEqual(docType.name, RUN_DOCUMENT_TYPE);
    state.documentTypeId = docType.id;
    const updated = await client.callTool({
      name: "update_document_type",
      arguments: { id: docType.id, match: "partial-update", matching_algorithm: 1 },
    }) as ToolResult;
    assertOk(updated, "update_document_type without name");
    const partial = parseToolText(updated) as { name: string; match: string };
    assert.equal(partial.name, RUN_DOCUMENT_TYPE);
    assert.equal(partial.match, "partial-update");
  });

  it("list_tags returns the tag created earlier in this run", async () => {
    assert.ok(state.tagId, "tag must be created before list_tags");
    const result = (await client.callTool({
      name: "list_tags",
      arguments: {},
    })) as ToolResult;
    assertOk(result, "list_tags");
    const data = parseToolText(result) as {
      results: { id: number; name: string }[];
    };
    assert.ok(Array.isArray(data.results), "results should be an array");
    const found = data.results.find((t) => t.id === state.tagId);
    assert.ok(found, `tag id=${state.tagId} not found in list_tags`);
    assert.strictEqual(found.name, RUN_TAG);
  });

  it("list_correspondents returns the correspondent created earlier in this run", async () => {
    assert.ok(state.correspondentId, "correspondent must be created first");
    const result = (await client.callTool({
      name: "list_correspondents",
      arguments: {},
    })) as ToolResult;
    assertOk(result, "list_correspondents");
    const data = parseToolText(result) as {
      results: { id: number; name: string }[];
    };
    const found = data.results.find((c) => c.id === state.correspondentId);
    assert.ok(found, `correspondent id=${state.correspondentId} not found`);
    assert.strictEqual(found.name, RUN_CORRESPONDENT);
  });

  it("list_storage_paths filters and paginates paths provisioned in Paperless", async () => {
    const prefix = `e2e-storage-${Date.now()}`;
    const paths: Array<{ id: number; name: string; path: string }> = [];
    try {
      for (const suffix of ["a", "b"]) {
        const response = await fetch(`${PAPERLESS_URL}/api/storage_paths/`, {
          method: "POST",
          headers: {
            Authorization: `Token ${PAPERLESS_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: `${prefix}-${suffix}`, path: `${prefix}/${suffix}` }),
        });
        assert.equal(response.status, 201, "storage path fixture creation failed");
        const { id, name, path } = await response.json() as { id: number; name: string; path: string };
        paths.push({ id, name, path });
      }

      const { tools } = await client.listTools();
      assert.ok(tools.some((tool) => tool.name === "list_storage_paths"));
      for (const page of [1, 2]) {
        const result = await client.callTool({
          name: "list_storage_paths",
          arguments: { name__istartswith: prefix, ordering: "name", page, page_size: 1 },
        }) as ToolResult;
        assertOk(result, "list_storage_paths");
        const data = parseToolText(result) as {
          count: number;
          next: string | null;
          previous: string | null;
          results: Array<{ id: number; name: string; path: string }>;
        };
        assert.equal(data.count, 2);
        assert.deepEqual(data.results.map(({ id, name, path }) => ({ id, name, path })), [paths[page - 1]]);
        assert.equal(data.next === null, page === 2);
        assert.equal(data.previous === null, page === 1);
      }

      const missing = await client.callTool({
        name: "list_storage_paths",
        arguments: { path__iexact: `${prefix}/missing` },
      }) as ToolResult;
      assertOk(missing, "list_storage_paths (no match)");
      const empty = parseToolText(missing) as { count: number; results: unknown[] };
      assert.equal(empty.count, 0);
      assert.deepEqual(empty.results, []);
    } finally {
      for (const { id } of paths) {
        const response = await fetch(`${PAPERLESS_URL}/api/storage_paths/${id}/`, {
          method: "DELETE",
          headers: { Authorization: `Token ${PAPERLESS_TOKEN}` },
        });
        assert.equal(response.status, 204, "storage path fixture cleanup failed");
      }
    }
  });

  it("list_tasks reports a failed upload and acknowledge_tasks clears it", async () => {
    const fileName = `e2e-corrupt-${Date.now()}.pdf`;
    const { tools } = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === "list_tasks"));
    assert.ok(tools.some((tool) => tool.name === "acknowledge_tasks"));

    // A PDF header followed by garbage passes the upload check, then fails in the consumer.
    const form = new FormData();
    form.append("document", new Blob([`%PDF-1.4\nnot a real pdf ${fileName}\n`]), fileName);
    const upload = await fetch(`${PAPERLESS_URL}/api/documents/post_document/`, {
      method: "POST",
      headers: { Authorization: `Token ${PAPERLESS_TOKEN}` },
      body: form,
    });
    assert.equal(upload.status, 200, "corrupt PDF upload was rejected before reaching the consumer");

    type Task = {
      id: number;
      task_name: string;
      task_file_name: string;
      type: string;
      status: string;
      result: string | null;
      acknowledged: boolean;
    };
    const listTasks = async (args: Record<string, unknown>): Promise<Task[]> => {
      const result = (await client.callTool({ name: "list_tasks", arguments: args })) as ToolResult;
      assertOk(result, "list_tasks");
      const data = parseToolText(result);
      assert.ok(Array.isArray(data), "list_tasks should return the task array as-is");
      return data as Task[];
    };

    const unacknowledgedUploads = { acknowledged: false, task_name: "consume_file" };
    let task: Task | undefined;
    for (let attempt = 0; attempt < 60 && !task; attempt++) {
      task = (await listTasks(unacknowledgedUploads)).find(
        (t) => t.task_file_name === fileName && t.status === "FAILURE"
      );
      if (!task) await new Promise((r) => setTimeout(r, 1000));
    }
    assert.ok(task, `no FAILURE task for ${fileName} within 60s`);
    assert.equal(task.acknowledged, false);
    assert.ok(task.result?.includes(fileName), `task result should name the file, got ${task.result}`);

    assert.ok((await listTasks({ type: task.type })).some((t) => t.id === task.id));
    assert.ok(!(await listTasks({ task_name: "check_sanity" })).some((t) => t.id === task.id));

    const failed = await listTasks({ status: "failure" });
    assert.ok(failed.some((t) => t.id === task.id));
    assert.ok(failed.every((t) => t.status === "FAILURE"));

    const ack = (await client.callTool({
      name: "acknowledge_tasks",
      arguments: { tasks: [task.id] },
    })) as ToolResult;
    assertOk(ack, "acknowledge_tasks");
    assert.deepEqual(parseToolText(ack), { result: 1 });

    assert.ok(!(await listTasks(unacknowledgedUploads)).some((t) => t.id === task.id));
    assert.ok((await listTasks({ acknowledged: true })).some((t) => t.id === task.id));
  });

  it("list_document_types returns the document type created earlier in this run", async () => {
    assert.ok(state.documentTypeId, "document type must be created first");
    const result = (await client.callTool({
      name: "list_document_types",
      arguments: {},
    })) as ToolResult;
    assertOk(result, "list_document_types");
    const data = parseToolText(result) as {
      results: { id: number; name: string }[];
    };
    const found = data.results.find((dt) => dt.id === state.documentTypeId);
    assert.ok(found, `document type id=${state.documentTypeId} not found`);
    assert.strictEqual(found.name, RUN_DOCUMENT_TYPE);
  });

  it("post_document uploads a PDF and resolves to a document id", async () => {
    const base64Pdf = MINIMAL_PDF.toString("base64");
    const result = (await client.callTool({
      name: "post_document",
      arguments: {
        file: base64Pdf,
        filename: "e2e-fixture.pdf",
        title: RUN_DOCUMENT_TITLE,
      },
    })) as ToolResult;
    assertOk(result, "post_document");
    const data = parseToolText(result) as { id?: number; status?: string };

    if (typeof data.id === "number") {
      state.documentId = data.id;
      return;
    }
    assert.ok(
      typeof data.status === "string",
      `post_document should return id or status, got ${JSON.stringify(data)}`
    );

    // Async ingestion: poll list_documents until our title appears.
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const listResult = (await client.callTool({
        name: "list_documents",
        arguments: { ordering: "-id", page_size: 20 },
      })) as ToolResult;
      if (!listResult.isError) {
        const list = parseToolText(listResult) as {
          results: Array<{ id: number; title: string }>;
        };
        const match = list.results.find((d) => d.title === RUN_DOCUMENT_TITLE);
        if (match) {
          state.documentId = match.id;
          return;
        }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(
      `Document with title "${RUN_DOCUMENT_TITLE}" not visible via list_documents after 60s (post_document status=${data.status})`
    );
  });

  it("list_documents returns pagination shape with count>=1", async () => {
    assert.ok(state.documentId, "document must be uploaded first");
    const result = (await client.callTool({
      name: "list_documents",
      arguments: {},
    })) as ToolResult;
    assertOk(result, "list_documents");
    const data = parseToolText(result) as {
      count: number;
      results: unknown[];
      next: unknown;
      previous: unknown;
    };
    assert.ok(typeof data.count === "number", "count should be a number");
    assert.ok(Array.isArray(data.results), "results should be an array");
    assert.ok(data.count >= 1, `expected count>=1, got ${data.count}`);
  });

  it("get_document returns the uploaded document by id", async () => {
    assert.ok(state.documentId, "document must be uploaded first");
    const result = (await client.callTool({
      name: "get_document",
      arguments: { id: state.documentId },
    })) as ToolResult;
    assertOk(result, "get_document");
    const doc = parseToolText(result) as {
      id: number;
      title: string;
      mime_type: string;
    };
    assert.strictEqual(doc.id, state.documentId);
    assert.strictEqual(doc.title, RUN_DOCUMENT_TITLE);
    assert.ok(typeof doc.mime_type === "string");
  });

  it("search_documents finds the uploaded document (with retry for Whoosh)", async () => {
    assert.ok(state.documentId, "document must be uploaded first");
    let data: { count: number; results: { id: number }[] } | undefined;
    let lastError = "";
    for (let attempt = 0; attempt < 10; attempt++) {
      const result = (await client.callTool({
        name: "search_documents",
        arguments: { query: RUN_DOCUMENT_TITLE },
      })) as ToolResult;
      if (result.isError) {
        lastError = errorText(result);
      } else {
        data = parseToolText(result) as {
          count: number;
          results: { id: number }[];
        };
        if (data.results.some((d) => d.id === state.documentId)) break;
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    assert.ok(data, `search_documents never returned a valid payload: ${lastError}`);
    assert.ok(
      data.results.some((d) => d.id === state.documentId),
      `uploaded document id=${state.documentId} not found in search results after retries`
    );
  });

  it("download_document returns a resource reference only (no inline bytes)", async () => {
    assert.ok(state.documentId, "document must be uploaded first");
    const result = (await client.callTool({
      name: "download_document",
      arguments: { id: state.documentId, original: true },
    })) as ToolResult;
    assertOk(result, "download_document");
    const resource = result.content.find((c) => c.type === "resource");
    assert.ok(
      resource,
      `should return a resource content item: ${errorText(result)}`
    );
    const r = resource.resource as {
      uri: string;
      mimeType?: string;
      blob?: string;
      text?: string;
    };
    assert.ok(
      r.uri?.startsWith("paperless://documents/"),
      `resource URI should use paperless:// scheme, got ${r.uri}`
    );
    assert.equal(
      r.blob,
      undefined,
      "tool result must not embed the file bytes as a base64 blob"
    );
    assert.ok(
      r.text === undefined || r.text === "",
      `tool result must not embed file content as text, got ${JSON.stringify(r.text)}`
    );
  });

  it("resources/read on a download URI returns the actual file bytes", async () => {
    assert.ok(state.documentId, "document must be uploaded first");
    const uri = `paperless://documents/${state.documentId}/download?original=true`;
    const read = (await client.readResource({ uri })) as {
      contents: Array<{ blob?: string; text?: string; mimeType?: string; uri: string }>;
    };
    const content = read.contents[0];
    assert.ok(content, "resources/read should return at least one content item");
    assert.equal(content.uri, uri);
    assert.ok(
      content.blob && content.blob.length > 0,
      "resources/read should return a non-empty base64 blob for the downloaded file"
    );
  });

  it("get_document_thumbnail returns a resource reference only (no inline bytes)", async () => {
    assert.ok(state.documentId, "document must be uploaded first");
    const result = (await client.callTool({
      name: "get_document_thumbnail",
      arguments: { id: state.documentId },
    })) as ToolResult;
    assertOk(result, "get_document_thumbnail");
    const resource = result.content.find((c) => c.type === "resource");
    assert.ok(
      resource,
      `should return a resource content item: ${errorText(result)}`
    );
    const r = resource.resource as {
      mimeType?: string;
      uri?: string;
      blob?: string;
      text?: string;
    };
    assert.ok(
      r.uri?.startsWith("paperless://documents/"),
      `thumbnail URI should use paperless:// scheme, got ${r.uri}`
    );
    assert.ok(
      r.mimeType?.startsWith("image/"),
      `thumbnail MIME type should be image/*, got ${r.mimeType}`
    );
    assert.equal(
      r.blob,
      undefined,
      "tool result must not embed the thumbnail bytes as a base64 blob"
    );
    assert.ok(
      r.text === undefined || r.text === "",
      `tool result must not embed thumbnail content as text, got ${JSON.stringify(r.text)}`
    );
  });

  it("resources/read on a thumb URI returns the actual image bytes", async () => {
    assert.ok(state.documentId, "document must be uploaded first");
    const uri = `paperless://documents/${state.documentId}/thumb`;
    const read = (await client.readResource({ uri })) as {
      contents: Array<{ blob?: string; text?: string; mimeType?: string; uri: string }>;
    };
    const content = read.contents[0];
    assert.ok(content, "resources/read should return at least one content item");
    assert.equal(content.uri, uri);
    assert.ok(
      content.mimeType?.startsWith("image/"),
      `thumbnail content mimeType should be image/*, got ${content.mimeType}`
    );
    assert.ok(
      content.blob && content.blob.length > 0,
      "resources/read should return a non-empty base64 blob for the thumbnail"
    );
  });

  it("resources/list does not enumerate documents at startup", async () => {
    assert.ok(state.documentId, "document must be uploaded first");
    const list = (await client.listResources()) as {
      resources: Array<{ uri: string; name?: string; mimeType?: string }>;
    };
    assert.deepEqual(
      list.resources,
      [],
      "resources/list must stay empty; use list_documents + resources/read on demand"
    );
  });

  it("bulk_edit_documents add_tags assigns the tag and get_document reflects it", async () => {
    // Regression for #100 / #89 (bulk-edit tag wiring).
    assert.ok(state.documentId && state.tagId, "document and tag must exist");
    const addResult = (await client.callTool({
      name: "bulk_edit_documents",
      arguments: {
        documents: [state.documentId],
        method: "modify_tags",
        add_tags: [state.tagId],
        remove_tags: [],
      },
    })) as ToolResult;
    assertOk(addResult, "bulk_edit_documents add_tags");

    await waitForDocumentTag(client, state.documentId, state.tagId, true);
  });

  it("bulk_edit_documents remove_tags removes the tag and get_document reflects it", async () => {
    assert.ok(state.documentId && state.tagId, "document and tag must exist");
    const removeResult = (await client.callTool({
      name: "bulk_edit_documents",
      arguments: {
        documents: [state.documentId],
        method: "modify_tags",
        add_tags: [],
        remove_tags: [state.tagId],
      },
    })) as ToolResult;
    assertOk(removeResult, "bulk_edit_documents remove_tags");

    await waitForDocumentTag(client, state.documentId, state.tagId, false);
  });

  it("create_custom_field creates a string field used by the filter tests", async () => {
    const result = (await client.callTool({
      name: "create_custom_field",
      arguments: { name: RUN_CUSTOM_FIELD, data_type: "string" },
    })) as ToolResult;
    assertOk(result, "create_custom_field");
    const field = parseToolText(result) as { id: number; name: string };
    assert.ok(typeof field.id === "number", `field.id should be a number, got ${JSON.stringify(field)}`);
    assert.strictEqual(field.name, RUN_CUSTOM_FIELD);
    state.customFieldId = field.id;
  });

  it("update_document sets archive_serial_number and the custom field value", async () => {
    assert.ok(state.documentId && state.customFieldId, "document and custom field must exist");
    const result = (await client.callTool({
      name: "update_document",
      arguments: {
        id: state.documentId,
        archive_serial_number: RUN_ASN,
        custom_fields: [{ field: state.customFieldId, value: RUN_CUSTOM_FIELD_VALUE }],
      },
    })) as ToolResult;
    assertOk(result, "update_document");
  });

  it("list_documents filters by exact archive_serial_number", async () => {
    assert.ok(state.documentId, "document must be uploaded first");
    const match = (await client.callTool({
      name: "list_documents",
      arguments: { archive_serial_number: RUN_ASN },
    })) as ToolResult;
    assertOk(match, "list_documents archive_serial_number");
    const matchData = parseToolText(match) as { results: Array<{ id: number }> };
    assert.ok(
      matchData.results.some((d) => d.id === state.documentId),
      `document id=${state.documentId} not found filtering by archive_serial_number=${RUN_ASN}`
    );

    // A different ASN must not return our document, proving the filter discriminates.
    const otherAsn = RUN_ASN === 0 ? 1 : RUN_ASN - 1;
    const miss = (await client.callTool({
      name: "list_documents",
      arguments: { archive_serial_number: otherAsn },
    })) as ToolResult;
    assertOk(miss, "list_documents archive_serial_number (other)");
    const missData = parseToolText(miss) as { results: Array<{ id: number }> };
    assert.ok(
      !missData.results.some((d) => d.id === state.documentId),
      `document id=${state.documentId} should not match archive_serial_number=${otherAsn}`
    );
  });

  it("list_documents filters by archive_serial_number__isnull", async () => {
    assert.ok(state.documentId, "document must be uploaded first");
    // Our document now has an ASN, so it must be excluded when isnull=true...
    const isnullTrue = (await client.callTool({
      name: "list_documents",
      arguments: { archive_serial_number__isnull: true, page_size: 100 },
    })) as ToolResult;
    assertOk(isnullTrue, "list_documents archive_serial_number__isnull=true");
    const trueData = parseToolText(isnullTrue) as { results: Array<{ id: number }> };
    assert.ok(
      !trueData.results.some((d) => d.id === state.documentId),
      `document id=${state.documentId} has an ASN and must not appear when archive_serial_number__isnull=true`
    );

    // ...and included when isnull=false.
    const isnullFalse = (await client.callTool({
      name: "list_documents",
      arguments: { archive_serial_number__isnull: false, page_size: 100 },
    })) as ToolResult;
    assertOk(isnullFalse, "list_documents archive_serial_number__isnull=false");
    const falseData = parseToolText(isnullFalse) as { results: Array<{ id: number }> };
    assert.ok(
      falseData.results.some((d) => d.id === state.documentId),
      `document id=${state.documentId} has an ASN and must appear when archive_serial_number__isnull=false`
    );
  });

  it("list_documents filters by custom_fields__icontains", async () => {
    assert.ok(state.documentId, "document must be uploaded first");
    const match = (await client.callTool({
      name: "list_documents",
      arguments: { custom_fields__icontains: RUN_CUSTOM_FIELD_VALUE },
    })) as ToolResult;
    assertOk(match, "list_documents custom_fields__icontains");
    const matchData = parseToolText(match) as { results: Array<{ id: number }> };
    assert.ok(
      matchData.results.some((d) => d.id === state.documentId),
      `document id=${state.documentId} not found filtering by custom_fields__icontains=${RUN_CUSTOM_FIELD_VALUE}`
    );

    const miss = (await client.callTool({
      name: "list_documents",
      arguments: { custom_fields__icontains: `no-such-${RUN_CUSTOM_FIELD_VALUE}` },
    })) as ToolResult;
    assertOk(miss, "list_documents custom_fields__icontains (no match)");
    const missData = parseToolText(miss) as { results: Array<{ id: number }> };
    assert.ok(
      !missData.results.some((d) => d.id === state.documentId),
      `document id=${state.documentId} should not match a custom_fields__icontains value it does not contain`
    );
  });

  it("list_documents filters by custom_field_query", async () => {
    assert.ok(state.documentId && state.customFieldId, "document and custom field must exist");
    const query = JSON.stringify([
      state.customFieldId,
      "icontains",
      RUN_CUSTOM_FIELD_VALUE,
    ]);
    const result = (await client.callTool({
      name: "list_documents",
      arguments: { custom_field_query: query },
    })) as ToolResult;
    assertOk(result, "list_documents custom_field_query");
    const data = parseToolText(result) as { results: Array<{ id: number }> };
    assert.ok(
      data.results.some((d) => d.id === state.documentId),
      `document id=${state.documentId} not found filtering by custom_field_query=${query}`
    );

    const missQuery = JSON.stringify([
      state.customFieldId,
      "icontains",
      `no-such-${RUN_CUSTOM_FIELD_VALUE}`,
    ]);
    const miss = (await client.callTool({
      name: "list_documents",
      arguments: { custom_field_query: missQuery },
    })) as ToolResult;
    assertOk(miss, "list_documents custom_field_query (no match)");
    const missData = parseToolText(miss) as { results: Array<{ id: number }> };
    assert.ok(
      !missData.results.some((d) => d.id === state.documentId),
      `document id=${state.documentId} should not match custom_field_query=${missQuery}`
    );
  });

  it("create_custom_field creates a select field, then reads back its options", async () => {
    const result = (await client.callTool({
      name: "create_custom_field",
      arguments: {
        name: RUN_SELECT_FIELD,
        data_type: "select",
        extra_data: {
          select_options: [
            { id: "keep", label: "Keep" },
            { id: "discard", label: "Discard" },
          ],
        },
      },
    })) as ToolResult;
    assertOk(result, "create_custom_field (select)");
    const created = parseToolText(result) as { id: number; data_type: string };
    assert.ok(
      typeof created.id === "number",
      `field.id should be a number, got ${JSON.stringify(created)}`
    );
    assert.strictEqual(created.data_type, "select");
    state.selectFieldId = created.id;

    const getResult = (await client.callTool({
      name: "get_custom_field",
      arguments: { id: created.id },
    })) as ToolResult;
    assertOk(getResult, "get_custom_field (select)");
    const field = parseToolText(getResult) as {
      extra_data?: {
        select_options?: Array<string | { id?: string; label?: string }>;
      };
    };
    const options = field.extra_data?.select_options ?? [];
    const labelOf = (opt: string | { label?: string } | undefined) =>
      typeof opt === "string" ? opt : opt?.label;
    const idOf = (opt: string | { id?: string } | undefined) =>
      typeof opt === "string" ? undefined : opt?.id;
    state.selectOptionLabel = labelOf(options[0]);
    // Paperless API v9+ stores and returns the select option's id (e.g. "keep"),
    // not the zero-based index that API v5 used.
    state.selectOptionValue = idOf(options[0]);
    assert.ok(
      state.selectOptionLabel && state.selectOptionValue && options.length >= 2,
      `expected the created select options, got ${JSON.stringify(options)}`
    );
  });

  it("update_document sets a select field by its option label (regression #119)", async () => {
    assert.ok(
      state.documentId && state.selectFieldId && state.selectOptionLabel,
      "document and select field must exist"
    );
    const result = (await client.callTool({
      name: "update_document",
      arguments: {
        id: state.documentId,
        custom_fields: [
          { field: state.selectFieldId, value: state.selectOptionLabel },
        ],
      },
    })) as ToolResult;
    assertOk(result, "update_document select by label");

    const docResult = (await client.callTool({
      name: "get_document",
      arguments: { id: state.documentId },
    })) as ToolResult;
    assertOk(docResult, "get_document after select update");
    const doc = parseToolText(docResult) as {
      custom_fields: Array<{ field: number; value: unknown }>;
    };
    const cf = (doc.custom_fields ?? []).find(
      (c) => c.field === state.selectFieldId
    );
    assert.ok(cf, `select field ${state.selectFieldId} should be set on the document`);
    assert.strictEqual(cf.value, state.selectOptionValue);
  });

  // bulk_edit select isn't asserted here: Paperless v2.20.15 rejects a select
  // value set via bulk_edit (any encoding) with an opaque 400 while
  // update_document succeeds — an upstream limitation. The resolver still sends
  // the correct value (covered by the handler unit tests).

  it("update_document rejects an unknown select option without a Paperless 500", async () => {
    assert.ok(
      state.documentId && state.selectFieldId,
      "document and select field must exist"
    );
    const result = (await client.callTool({
      name: "update_document",
      arguments: {
        id: state.documentId,
        custom_fields: [
          { field: state.selectFieldId, value: "definitely-not-an-option" },
        ],
      },
    })) as ToolResult;
    assert.ok(
      result.isError,
      "an unknown select option should be rejected by the MCP before reaching Paperless"
    );
    assert.match(errorText(result), /definitely-not-an-option/);
  });

  it("delete_custom_field removes the select field when confirmed", async () => {
    assert.ok(state.selectFieldId, "select field must exist");
    const result = (await client.callTool({
      name: "delete_custom_field",
      arguments: { id: state.selectFieldId, confirm: true },
    })) as ToolResult;
    assertOk(result, "delete_custom_field");
    state.selectFieldId = undefined;
  });
});

describe("Paperless MCP mail rule E2E scenario", () => {
  it("provisions a mail account to attach rules to", async () => {
    state.mailAccountId = await createMailAccount(RUN_MAIL_ACCOUNT);
    assert.ok(
      typeof state.mailAccountId === "number",
      "mail account id should be a number"
    );
  });

  it("list_mail_accounts returns the account with its password redacted", async () => {
    assert.ok(state.mailAccountId, "mail account must be created first");
    const result = (await client.callTool({
      name: "list_mail_accounts",
      arguments: {},
    })) as ToolResult;
    assertOk(result, "list_mail_accounts");
    const data = parseToolText(result) as {
      results: Array<{ id: number; name: string; password?: unknown }>;
    };
    const found = data.results.find((a) => a.id === state.mailAccountId);
    assert.ok(found, `mail account id=${state.mailAccountId} not found`);
    assert.strictEqual(found.name, RUN_MAIL_ACCOUNT);
    assert.strictEqual(
      found.password,
      undefined,
      "list_mail_accounts must not expose account passwords"
    );
  });

  it("get_mail_account returns the account with its password redacted", async () => {
    assert.ok(state.mailAccountId, "mail account must be created first");
    const result = (await client.callTool({
      name: "get_mail_account",
      arguments: { id: state.mailAccountId },
    })) as ToolResult;
    assertOk(result, "get_mail_account");
    const account = parseToolText(result) as {
      id: number;
      name: string;
      password?: unknown;
    };
    assert.strictEqual(account.id, state.mailAccountId);
    assert.strictEqual(account.name, RUN_MAIL_ACCOUNT);
    assert.strictEqual(
      account.password,
      undefined,
      "get_mail_account must not expose the account password"
    );
  });

  it("create_mail_rule creates a rule against the account", async () => {
    assert.ok(state.mailAccountId, "mail account must be created first");
    const result = (await client.callTool({
      name: "create_mail_rule",
      arguments: {
        name: RUN_MAIL_RULE,
        account: state.mailAccountId,
        folder: "INBOX",
        filter_subject: "invoice",
        action: 3, // mark as read
        attachment_type: 1,
      },
    })) as ToolResult;
    assertOk(result, "create_mail_rule");
    const rule = parseToolText(result) as {
      id: number;
      name: string;
      account: number;
    };
    assert.ok(typeof rule.id === "number", `rule.id should be a number, got ${JSON.stringify(rule)}`);
    assert.strictEqual(rule.name, RUN_MAIL_RULE);
    assert.strictEqual(rule.account, state.mailAccountId);
    state.mailRuleId = rule.id;
  });

  it("list_mail_rules returns the rule created earlier in this run", async () => {
    assert.ok(state.mailRuleId, "mail rule must be created first");
    const result = (await client.callTool({
      name: "list_mail_rules",
      arguments: {},
    })) as ToolResult;
    assertOk(result, "list_mail_rules");
    const data = parseToolText(result) as {
      results: Array<{ id: number; name: string }>;
    };
    const found = data.results.find((r) => r.id === state.mailRuleId);
    assert.ok(found, `mail rule id=${state.mailRuleId} not found in list_mail_rules`);
    assert.strictEqual(found.name, RUN_MAIL_RULE);
  });

  it("get_mail_rule returns the rule by id", async () => {
    assert.ok(state.mailRuleId, "mail rule must be created first");
    const result = (await client.callTool({
      name: "get_mail_rule",
      arguments: { id: state.mailRuleId },
    })) as ToolResult;
    assertOk(result, "get_mail_rule");
    const rule = parseToolText(result) as { id: number; name: string };
    assert.strictEqual(rule.id, state.mailRuleId);
    assert.strictEqual(rule.name, RUN_MAIL_RULE);
  });

  it("update_mail_rule patches only the supplied fields", async () => {
    assert.ok(state.mailRuleId, "mail rule must be created first");
    const result = (await client.callTool({
      name: "update_mail_rule",
      arguments: { id: state.mailRuleId, enabled: false },
    })) as ToolResult;
    assertOk(result, "update_mail_rule");
    const rule = parseToolText(result) as {
      id: number;
      name: string;
      enabled: boolean;
    };
    assert.strictEqual(rule.id, state.mailRuleId);
    assert.strictEqual(rule.enabled, false, "enabled should be patched to false");
    assert.strictEqual(
      rule.name,
      RUN_MAIL_RULE,
      "unsupplied fields like name should be left unchanged"
    );
  });

  it("process_mail_account accepts the empty-body request (settles the required-body question)", async () => {
    assert.ok(state.mailAccountId, "mail account must be created first");
    const result = (await client.callTool({
      name: "process_mail_account",
      arguments: { id: state.mailAccountId },
    })) as ToolResult;

    if (!result.isError) {
      const data = parseToolText(result) as { status?: string };
      assert.strictEqual(data.status, "processed");
      return;
    }

    // Processing may fail asynchronously against the unreachable dummy IMAP
    // server, but the open question is whether POST .../process/ accepts our
    // empty JSON body or rejects it as a missing required MailAccountRequest.
    // A validation error ("field is required") would prove the body must be
    // populated; any other failure is unrelated to that question.
    const msg = errorText(result);
    assert.ok(
      !/required|may not be (blank|null)|this field/i.test(msg),
      `process_mail_account rejected the empty body as invalid: ${msg}`
    );
  });

  it("delete_mail_rule removes the rule when confirmed", async () => {
    assert.ok(state.mailRuleId, "mail rule must be created first");
    const result = (await client.callTool({
      name: "delete_mail_rule",
      arguments: { id: state.mailRuleId, confirm: true },
    })) as ToolResult;
    assertOk(result, "delete_mail_rule");
    const data = parseToolText(result) as { status?: string };
    assert.strictEqual(data.status, "deleted");

    const listResult = (await client.callTool({
      name: "list_mail_rules",
      arguments: {},
    })) as ToolResult;
    assertOk(listResult, "list_mail_rules after delete");
    const list = parseToolText(listResult) as {
      results: Array<{ id: number }>;
    };
    assert.ok(
      !list.results.some((r) => r.id === state.mailRuleId),
      `mail rule id=${state.mailRuleId} should be gone after delete`
    );
    state.mailRuleId = undefined;
  });
});

describe("Paperless MCP enrichment pagination regression", () => {
  // convertDocsWithNames built its id->name maps from a bare list call, which
  // Paperless serves 25 rows at a time ordered by name. Any correspondent past
  // page 1 was missing from the map and its `name` silently became the
  // stringified id. Create enough correspondents to push one onto page 2, then
  // confirm a document referencing it still resolves the real name.
  const PARTITION_COUNT = 30;
  const runMarker = `zzz-e2e-page-${Date.now()}`;
  let farCorrespondentId: number | undefined;
  let farCorrespondentName: string | undefined;

  it("creates enough correspondents to fill more than one API page", async () => {
    for (let i = 0; i < PARTITION_COUNT; i++) {
      const name = `${runMarker}-${String(i).padStart(3, "0")}`;
      const res = (await client.callTool({
        name: "create_correspondent",
        arguments: { name },
      })) as ToolResult;
      assertOk(res, `create_correspondent ${name}`);
      const created = parseToolText(res) as { id: number };
      farCorrespondentId = created.id;
      farCorrespondentName = name;
    }
    assert.ok(farCorrespondentId, "expected to create correspondents");
  });

  it("get_document resolves a correspondent name that only exists beyond page 1", async () => {
    assert.ok(
      state.documentId && farCorrespondentId && farCorrespondentName,
      "document and far-page correspondent must exist"
    );

    const updateResult = (await client.callTool({
      name: "update_document",
      arguments: { id: state.documentId, correspondent: farCorrespondentId },
    })) as ToolResult;
    assertOk(updateResult, "update_document set far-page correspondent");

    const docResult = (await client.callTool({
      name: "get_document",
      arguments: { id: state.documentId },
    })) as ToolResult;
    assertOk(docResult, "get_document after far-page correspondent");
    const doc = parseToolText(docResult) as {
      correspondent: { id: number; name: string } | null;
    };

    assert.ok(doc.correspondent, "document should have a correspondent");
    assert.strictEqual(doc.correspondent.id, farCorrespondentId);
    assert.strictEqual(
      doc.correspondent.name,
      farCorrespondentName,
      `correspondent past page 1 should resolve to its real name, not the ` +
        `stringified id (got "${doc.correspondent.name}")`
    );
  });
});
