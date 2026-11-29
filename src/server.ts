import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type express from "express";
import { PaperlessAPI } from "./api/PaperlessAPI";
import { registerDocumentResources } from "./resources/documents";
import { registerCorrespondentTools } from "./tools/correspondents";
import { registerCustomFieldTools } from "./tools/customFields";
import { registerDocumentTools } from "./tools/documents";
import { registerDocumentTypeTools } from "./tools/documentTypes";
import { registerMailTools } from "./tools/mail";
import { registerNoteTools } from "./tools/notes";
import { registerTagTools } from "./tools/tags";
import { registerTaskTools } from "./tools/tasks";
import { registerStoragePathTools } from "./tools/storagePaths";

export interface CreateMcpServerOptions {
  baseUrl: string;
  token: string;
  version: string;
  publicUrl: string;
}

// The MCP TypeScript SDK's zod->JSON-Schema conversion stamps every tool's
// `inputSchema` with a draft-07 dialect label
// (`"$schema": "http://json-schema.org/draft-07/schema#"`). MCP clients that
// validate tool schemas against JSON Schema 2020-12 only (Claude Code / Claude
// Desktop, as of ~Aug 2026) silently drop every tool that declares it, so the
// whole toolset disappears from those clients (#170 /
// anthropics/claude-code#88882). Strip the dialect label from advertised
// schemas; it carries no validation meaning here. Remove once the SDK emits
// 2020-12 (or omits `$schema`).
function stripSchemaDialect(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) stripSchemaDialect(item);
    return;
  }
  if (node && typeof node === "object") {
    delete (node as Record<string, unknown>).$schema;
    for (const value of Object.values(node as Record<string, unknown>)) {
      stripSchemaDialect(value);
    }
  }
}

export function createMcpServer({
  baseUrl,
  token,
  version,
  publicUrl,
}: CreateMcpServerOptions): McpServer {
  const api = new PaperlessAPI(baseUrl, token);
  const server = new McpServer(
    { name: "paperless-ngx", version },
    { instructions: buildInstructions(publicUrl) }
  );
  registerDocumentTools(server, api);
  registerDocumentResources(server, api);
  registerNoteTools(server, api);
  registerTagTools(server, api);
  registerCorrespondentTools(server, api);
  registerDocumentTypeTools(server, api);
  registerCustomFieldTools(server, api);
  registerMailTools(server, api);
  registerStoragePathTools(server, api);
  registerTaskTools(server, api);

  // Strip the draft-07 `$schema` dialect label from the SDK-generated
  // tools/list response so 2020-12-only clients keep the tools (see
  // stripSchemaDialect above). There is no public post-processing hook for
  // tools/list, so wrap the handler the SDK registered on the low-level server.
  const requestHandlers = (
    server.server as unknown as {
      _requestHandlers: Map<
        string,
        (request: unknown, extra: unknown) => unknown
      >;
    }
  )._requestHandlers;
  const originalListTools = requestHandlers.get("tools/list");
  if (!originalListTools) {
    throw new Error(
      "paperless-mcp (#170): tools/list handler not registered — MCP SDK " +
        "internals changed; re-verify the $schema strip."
    );
  }
  requestHandlers.set("tools/list", async (request, extra) => {
    const result = (await originalListTools(request, extra)) as {
      tools?: unknown;
    };
    stripSchemaDialect(result?.tools);
    return result;
  });

  return server;
}

export interface ResolveTokenOptions {
  /**
   * Server-configured token used as a fallback for unauthenticated requests.
   * Only consulted when `allowAnonymous` is true.
   */
  fallbackToken?: string;
  /**
   * When true, requests without a `Bearer` header fall back to `fallbackToken`
   * (the legacy behaviour). When false (the default in HTTP mode), a request
   * without a `Bearer` header is rejected and never uses the server token.
   */
  allowAnonymous: boolean;
}

export function getBearerToken(
  req: express.Request,
  options: ResolveTokenOptions
): string | undefined {
  const authHeader = req.headers["authorization"];
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }
  if (options.allowAnonymous) {
    return options.fallbackToken || undefined;
  }
  return undefined;
}

export function sendUnauthorized(res: express.Response): void {
  // Log operator-facing guidance server-side; keep the wire response minimal so
  // we don't echo configuration hints back to unauthenticated callers.
  console.error(
    "[paperless-mcp] Rejected request with no 'Authorization: Bearer <paperless-ngx-api-token>' header. " +
      "As of v2.0.0, HTTP mode requires a per-request Bearer token and no longer falls back to the " +
      "server-configured token for unauthenticated requests. Have clients send their Paperless-NGX API " +
      "token as a Bearer token, or restart the server with --no-auth to use the server token for " +
      "unauthenticated requests (trusted/local networks only)."
  );
  res
    .status(401)
    .set("WWW-Authenticate", 'Bearer realm="paperless-mcp"')
    .json({ error: "unauthorized" });
}

function buildInstructions(publicUrl: string): string {
  return `
Paperless-NGX MCP Server Instructions

⚠️ CRITICAL: Always differentiate between operations on specific documents vs operations on the entire system:

- REMOVE operations (e.g., remove_tag in bulk_edit_documents): Affect only the specified documents, items remain in the system
- DELETE operations (e.g., delete_tag, delete_correspondent): Permanently delete items from the entire system, affecting ALL documents that use them

When a user asks to "remove" something, prefer operations that affect specific documents. Only use DELETE operations when explicitly asked to delete from the system.

To view documents in your Paperless-NGX web interface, construct URLs using this pattern:
${publicUrl}/documents/{document_id}/

Example: If your base URL is "http://localhost:8000", the web interface URL would be "http://localhost:8000/documents/123/" for document ID 123.

The document tools return JSON data with document IDs that you can use to construct these URLs.
        `;
}
