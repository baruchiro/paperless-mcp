import { McpServer } from "@modelcontextprotocol/sdk/server/mcp";
import { z } from "zod";
import { readFile, access, stat, realpath } from "fs/promises";
import { constants } from "fs";
import { basename, isAbsolute } from "path";
import { convertDocsWithNames } from "../api/documentEnhancer";
import {
  DEFAULT_MAX_PASSAGES,
  DEFAULT_PASSAGE_WINDOW,
  buildSearchPassage,
  extractSearchTerms,
} from "./passages";
import { PaperlessAPI } from "../api/PaperlessAPI";
import { CREATE, DESTRUCTIVE, DESTRUCTIVE_NOT_IDEMPOTENT, READ_ONLY } from "./utils/annotations";
import { arrayNotEmpty } from "./utils/empty";
import {
  BuildDocumentQueryArgs,
  DOCUMENT_QUERY_BASE_ARGS_SHAPE,
  buildDocumentQueryString,
  LIST_DOCUMENTS_ARGS_SHAPE,
  QUERY_DOCUMENTS_ARGS_SHAPE,
  SEARCH_DOCUMENTS_ARGS_SHAPE,
  paperlessFiltersSchema,
} from "./utils/documentQuery";
import { withErrorHandling } from "./utils/middlewares";
import { validateCustomFields } from "./utils/monetary";
import { resolveSelectCustomFieldValues } from "./utils/selectFields";
import { CUSTOM_FIELD_VALUE_DESCRIPTION } from "./utils/descriptions";
import {
  buildDocumentResourceUri,
  buildThumbnailResourceUri,
} from "./utils/resourceUri";

export type BulkCustomFieldValue = string | number | boolean | number[] | null;

export type BulkCustomFieldUpdate = {
  field: number;
  value: BulkCustomFieldValue;
};

export type BulkCustomFieldParameters = {
  add_custom_fields?: Record<string, BulkCustomFieldValue>;
  remove_custom_fields?: number[];
};

const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024;

const ALLOWED_UPLOAD_PATHS = process.env.PAPERLESS_MCP_UPLOAD_PATHS
  ? process.env.PAPERLESS_MCP_UPLOAD_PATHS.split(":")
  : [];

/** Validates that a file path is safe to read for document upload. */
export async function validateFilePath(filePath: string): Promise<void> {
  if (!isAbsolute(filePath)) {
    throw new Error("file_path must be an absolute path");
  }

  // Resolve symlinks to get canonical path for allowlist checks
  let realPath: string;
  try {
    realPath = await realpath(filePath);
  } catch {
    throw new Error("File not found");
  }

  if (ALLOWED_UPLOAD_PATHS.length > 0) {
    const isAllowed = ALLOWED_UPLOAD_PATHS.some((allowedPath) => {
      return realPath.startsWith(allowedPath + "/") || realPath === allowedPath;
    });
    if (!isAllowed) {
      throw new Error(
        "file_path is outside allowed upload directories. " +
        "Configure PAPERLESS_MCP_UPLOAD_PATHS environment variable to specify allowed paths."
      );
    }
  }

  const stats = await stat(realPath);

  if (!stats.isFile()) {
    throw new Error("Path must point to a regular file");
  }

  if (stats.size > MAX_FILE_SIZE_BYTES) {
    throw new Error(
      `File size (${Math.round(stats.size / 1024 / 1024)}MB) exceeds maximum allowed size (${MAX_FILE_SIZE_BYTES / 1024 / 1024}MB)`
    );
  }

  if (stats.size === 0) {
    throw new Error("File is empty");
  }
}

/**
 * Builds Paperless-NGX bulk edit parameters from base parameters plus optional
 * custom field updates.
 *
 * Paperless-NGX expects custom field bulk updates as an `add_custom_fields`
 * record keyed by custom field id. `addCustomFields` is accepted as an array for
 * the MCP tool schema and transformed into that id-to-value record while
 * preserving supported value types, including `number[]` document links and
 * `null` resets. Passing an empty `addCustomFields` array intentionally produces
 * an empty `add_custom_fields` record.
 *
 * When `includeCustomFieldDefaults` is true, the function also initializes
 * `add_custom_fields` and `remove_custom_fields` with empty defaults using
 * nullish coalescing (`??=`). This keeps the `modify_custom_fields` method's
 * payload shape acceptable to Paperless even when no field values are supplied.
 *
 * @param parameters - Base bulk edit parameters to include in the result.
 * @param addCustomFields - Optional custom field updates to map by field id.
 * @param includeCustomFieldDefaults - Whether to include empty custom field
 * defaults required by `modify_custom_fields`.
 * @returns The merged API parameters with custom field updates transformed into
 * Paperless-NGX's `add_custom_fields` record shape.
 */
export function buildBulkEditParameters<T extends Record<string, unknown>>(
  parameters: T,
  addCustomFields?: BulkCustomFieldUpdate[],
  includeCustomFieldDefaults = false,
  includeTagDefaults = false
): T & BulkCustomFieldParameters {
  const apiParameters: T & BulkCustomFieldParameters = {
    ...parameters,
  };

  if (addCustomFields) {
    apiParameters.add_custom_fields = Object.fromEntries(
      addCustomFields.map((customField) => [
        String(customField.field),
        customField.value,
      ])
    );
  }

  if (includeCustomFieldDefaults) {
    apiParameters.add_custom_fields ??= {};
    apiParameters.remove_custom_fields ??= [];
  }

  if (includeTagDefaults) {
    (apiParameters as Record<string, unknown>).add_tags ??= [];
    (apiParameters as Record<string, unknown>).remove_tags ??= [];
  }

  return apiParameters;
}

async function executeDocumentQuery(
  api: PaperlessAPI,
  args: BuildDocumentQueryArgs
) {
  const docsResponse = await api.getDocuments(buildDocumentQueryString(args));
  return convertDocsWithNames(docsResponse, api);
}

/**
 * Filter arguments accepted by `search_passages`.
 *
 * The base document-query shape minus `search`: this tool's full-text input is
 * `query`, and exposing both would invite a caller to set one, see no effect,
 * and conclude the tool is broken. Derived rather than hand-copied so the two
 * tools cannot drift -- the same failure this codebase already hit once when a
 * copied union went stale.
 */
const { search: _search, ...PASSAGE_FILTER_ARGS_SHAPE } = {
  ...DOCUMENT_QUERY_BASE_ARGS_SHAPE,
  // `custom_field_query` lives on QUERY_DOCUMENTS_ARGS_SHAPE, not on the base
  // shape, so deriving from the base alone silently dropped it and a caller
  // could not use the same structured filter here that query_documents accepts.
  custom_field_query: QUERY_DOCUMENTS_ARGS_SHAPE.custom_field_query,
};

export function registerDocumentTools(server: McpServer, api: PaperlessAPI) {
  server.tool(
    "bulk_edit_documents",
    "Perform bulk operations on multiple documents. Note: 'remove_tag' removes a tag from specific documents (tag remains in system), while 'delete_tag' permanently deletes a tag from the entire system. ⚠️ WARNING: 'delete' moves documents to the trash on Paperless-ngx 2.10+ (temporarily restorable; retention depends on server policy and documents may be permanently removed automatically or manually); older versions permanently delete them. Confirmation is required in all versions.",
    {
      documents: z.array(z.number()),
      method: z.enum([
        "set_correspondent",
        "set_document_type",
        "set_storage_path",
        "add_tag",
        "remove_tag",
        "modify_tags",
        "modify_custom_fields",
        "delete",
        "reprocess",
        "set_permissions",
        "merge",
        "split",
        "rotate",
        "delete_pages",
      ]),
      correspondent: z.number().optional(),
      document_type: z.number().optional(),
      storage_path: z.number().optional(),
      tag: z.number().optional(),
      add_tags: z.array(z.number()).optional().transform(arrayNotEmpty),
      remove_tags: z.array(z.number()).optional().transform(arrayNotEmpty),
      add_custom_fields: z
        .array(
          z.object({
            field: z.number(),
            value: z.union([
              z.string(),
              z.number(),
              z.boolean(),
              z.array(z.number()),
              z.null(),
            ]).describe(CUSTOM_FIELD_VALUE_DESCRIPTION),
          })
        )
        .optional()
        .transform(arrayNotEmpty),
      remove_custom_fields: z
        .array(z.number())
        .optional()
        .transform(arrayNotEmpty),
      set_permissions: z
        .object({
          view: z
            .object({
              users: z.array(z.number()).optional(),
              groups: z.array(z.number()).optional(),
            })
            .strict()
            .optional(),
          change: z
            .object({
              users: z.array(z.number()).optional(),
              groups: z.array(z.number()).optional(),
            })
            .strict()
            .optional(),
        })
        // strict: a misspelled action ("read") must not silently collapse
        // into {} and clear permissions/ownership.
        .strict()
        .optional()
        .describe(
          "For set_permissions: view/change permissions to apply. Omitted actions (view/change) and omitted users/groups lists are left untouched; an empty list [] removes all (unless merge is true). Omit entirely for owner-only changes."
        ),
      owner: z
        .number()
        .int()
        .nullable()
        .optional()
        .describe(
          "For set_permissions: new owner user ID, or null to remove the owner. Unless merge is true, omitting owner also clears the current owner."
        ),
      merge: z
        .boolean()
        .optional()
        .describe(
          "For set_permissions: true adds to existing permissions and keeps the current owner; false (default) replaces the listed users/groups"
        ),
      metadata_document_id: z.number().optional(),
      delete_originals: z.boolean().optional(),
      pages: z.string().optional(),
      degrees: z.number().optional(),
      confirm: z
        .boolean()
        .optional()
        .describe(
          "Must be true when method is 'delete' to confirm destructive operation"
        ),
    },
    { ...DESTRUCTIVE_NOT_IDEMPOTENT, title: "Bulk edit documents" },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      if (args.method === "delete" && !args.confirm) {
        throw new Error(
          "Confirmation required for destructive operation. Set confirm: true to proceed."
        );
      }
      if (
        args.method === "set_permissions" &&
        !args.set_permissions &&
        args.owner === undefined
      ) {
        throw new Error(
          "Method 'set_permissions' requires set_permissions and/or owner."
        );
      }
      const { documents, method, add_custom_fields, confirm, ...parameters } = args;
      if (method === "set_permissions") {
        // Paperless rejects (Paperless <= 3.0.5: crashes with a 500 on) a missing
        // set_permissions key even for owner-only changes.
        parameters.set_permissions ??= {};
      }

      validateCustomFields(add_custom_fields);
      const resolvedCustomFields = await resolveSelectCustomFieldValues(
        api,
        add_custom_fields,
        "stored"
      );

      const response = await api.bulkEditDocuments(
        documents,
        method,
        method === "delete"
          ? {}
          : buildBulkEditParameters(
              parameters,
              resolvedCustomFields,
              method === "modify_custom_fields",
              method === "modify_tags"
            )
      );
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ result: response.result || response }),
          },
        ],
      };
    })
  );

  const postDocumentBaseSchema = z.object({
    file: z.string().optional().describe("Base64-encoded file content. Either 'file' or 'file_path' must be provided."),
    file_path: z.string().optional().describe("Absolute path to a file on the server's filesystem. Either 'file' or 'file_path' must be provided. The filename is derived from the path unless 'filename' is also specified. For security, configure PAPERLESS_MCP_UPLOAD_PATHS to restrict allowed directories."),
    filename: z.string().optional().describe("Filename for the uploaded document. Required when using 'file', optional when using 'file_path' (defaults to the basename of the path)."),
    title: z.string().optional(),
    created: z.string().optional(),
    correspondent: z.number().optional(),
    document_type: z.number().optional(),
    storage_path: z.number().optional(),
    tags: z.array(z.number()).optional(),
    archive_serial_number: z.number().optional(),
    custom_fields: z.array(z.number()).optional(),
  });

  const postDocumentSchema = postDocumentBaseSchema.superRefine((data, ctx) => {
    const hasFile = data.file !== undefined;
    const hasFilePath = data.file_path !== undefined;

    if (!hasFile && !hasFilePath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Either 'file' (base64) or 'file_path' must be provided.",
        path: ["file"],
      });
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Either 'file' (base64) or 'file_path' must be provided.",
        path: ["file_path"],
      });
    }

    if (hasFile && hasFilePath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Only one of 'file' or 'file_path' should be provided, not both.",
        path: ["file"],
      });
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Only one of 'file' or 'file_path' should be provided, not both.",
        path: ["file_path"],
      });
    }

    if (hasFile && !data.filename) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "'filename' is required when using 'file' (base64 mode).",
        path: ["filename"],
      });
    }

    if (hasFilePath && data.file_path && !isAbsolute(data.file_path)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "file_path must be an absolute path",
        path: ["file_path"],
      });
    }
  });

  server.tool(
    "post_document",
    "Upload a new document to Paperless-NGX with optional metadata like title, correspondent, document type, tags, and custom fields. Provide either 'file' (base64-encoded content) or 'file_path' (absolute path to a file on the server's filesystem). Using file_path avoids base64 encoding overhead for large files. SECURITY: When using file_path, set PAPERLESS_MCP_UPLOAD_PATHS environment variable to restrict uploads to specific directories (colon-separated paths).",
    postDocumentBaseSchema.shape,
    { ...CREATE, title: "Upload document" },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");

      const validationResult = postDocumentSchema.safeParse(args);
      if (!validationResult.success) {
        throw new Error(validationResult.error.issues.map(e => e.message).join("; "));
      }

      let document: Buffer;
      let filename: string;

      if (args.file_path) {
        await validateFilePath(args.file_path);

        try {
          document = await readFile(args.file_path);
        } catch (err) {
          throw new Error("Failed to read file");
        }

        filename = args.filename || basename(args.file_path);
        if (!filename) {
          throw new Error("Could not derive filename from file_path");
        }
      } else if (args.file) {
        const base64Regex = /^[A-Za-z0-9+/]*={0,2}$/;
        if (!base64Regex.test(args.file)) {
          throw new Error(
            "Invalid base64-encoded file data. Please provide a valid base64 string."
          );
        }

        document = Buffer.from(args.file, "base64");

        if (document.length > MAX_FILE_SIZE_BYTES) {
          throw new Error(
            `File size (${Math.round(document.length / 1024 / 1024)}MB) exceeds maximum allowed size (${MAX_FILE_SIZE_BYTES / 1024 / 1024}MB)`
          );
        }
        if (document.length === 0) {
          throw new Error("File is empty");
        }

        filename = args.filename!;
      } else {
        // This should never happen due to schema validation, but TypeScript needs it
        throw new Error("Either 'file' (base64) or 'file_path' must be provided.");
      }

      const { file, file_path, filename: _fn, ...metadata } = args;

      const response = await api.postDocument(document, filename, metadata);
      let result;
      if (typeof response === "string" && /^\d+$/.test(response)) {
        result = { id: Number(response) };
      } else {
        result = { status: response };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result),
          },
        ],
      };
    })
  );

  server.tool(
    "list_documents",
    "List and filter documents with pagination and common Paperless filters such as title search, correspondent, document type, tag, storage path, creation date, archive serial number, and simple custom field filters. Use 'query_documents' for full-text query, structured custom field conditions, or advanced documented /api/documents/ query parameters. IMPORTANT: For queries like 'the last 3 contributions' or when searching by tag, correspondent, document type, or storage path, first use the relevant lookup tool to find the correct ID. Note: Document content is excluded from results by default. Use 'get_document_content' when you need the document text.",
    LIST_DOCUMENTS_ARGS_SHAPE,
    { ...READ_ONLY, title: "List documents" },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      return executeDocumentQuery(api, args);
    })
  );

  server.tool(
    "query_documents",
    "Query documents using the full-text query engine plus structured Paperless filters. Use this for complex filtering, custom field conditions, or any documented /api/documents/ query parameters that are not exposed as first-class arguments. Prefer the dedicated top-level arguments where available. custom_field_query supports [field_name_or_id, operator, value] leaves or ['AND'|'OR', [clause1, clause2]] groups. Note: Document content is excluded from results by default. Use 'get_document_content' when you need the document text.",
    QUERY_DOCUMENTS_ARGS_SHAPE,
    { ...READ_ONLY, title: "Query documents" },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      return executeDocumentQuery(api, args);
    })
  );

  server.tool(
    "search_passages",
    "Search documents full-text and return bounded text passages around each hit instead of whole documents. The window is anchored on the server's own highlighted phrase (falling back to the LONGEST matching query term, then the document head), so the returned passage contains the actual hit even when stemming matched a word variant. Returns document id, title, score, offset, content_length, and the highlighted snippet. Use this to locate and skim evidence across many documents without flooding context. Raise max_passages or narrow the query to see more hits; use get_document with a returned id for full metadata.",
    {
      query: z
        .string()
        .min(1)
        .describe("Full-text query (same syntax as query_documents)."),
      window: z
        .number()
        .int()
        .min(200)
        .max(4000)
        .optional()
        .describe("Characters per passage (default 800)."),
      max_passages: z
        .number()
        .int()
        .min(1)
        // Capped at five because that is the contract issue #158 states: "max 5
        // passages". Allowing 20 here would make the tool quietly disagree with
        // the spec a caller read before asking for it.
        .max(5)
        .optional()
        .describe("Maximum passages to return (default 5, maximum 5)."),
      ...PASSAGE_FILTER_ARGS_SHAPE,
      paperless_filters: paperlessFiltersSchema
        .optional()
        .describe(
          "Additional documented /api/documents/ Paperless filters. Keys must match Paperless query parameter names exactly."
        ),
    },
    { ...READ_ONLY, title: "Search passages" },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const terms = extractSearchTerms(args.query);
      const window = args.window ?? DEFAULT_PASSAGE_WINDOW;
      const maxPassages = args.max_passages ?? DEFAULT_MAX_PASSAGES;
      const {
        window: _window,
        max_passages: _maxPassages,
        ...searchArgs
      } = args;
      const { query: _rawQuery, ...filterArgs } = searchArgs;
      // `fields` restricts which fields Paperless returns, and three of them are
      // not optional for this tool:
      //
      //   content -> without it there is nothing to window, and every passage
      //              comes back with content_available false;
      //   id      -> without it the caller cannot feed the passage back into
      //              get_document or get_document_content;
      //   title   -> without it the caller cannot tell two passages apart.
      //
      // `id` and `title` fail SILENTLY, which is why they are checked here rather
      // than left to the type system: the passage builder declares them non-optional
      // (`id: number`, `title: string`), so a Paperless response that omits them
      // yields `{ id: undefined, title: undefined }` and JSON.stringify drops the
      // keys entirely. The caller then receives a passage with no identity at all
      // and no error to explain it.
      //
      // `fields` also arrives in two shapes -- paperlessFiltersSchema accepts a
      // scalar or an array for every filter key, and a scalar may itself be a
      // comma-separated list. Normalizing before the check closes the gap where
      // `fields: "id,title"` skipped an array-only guard and reached Paperless
      // without content. Absent `fields` means "return everything" and stays valid.
      const rawFields = filterArgs.paperless_filters?.["fields"];
      if (rawFields !== undefined) {
        const requestedFields = (Array.isArray(rawFields) ? rawFields : [rawFields])
          .flatMap((value) => String(value).split(","))
          .map((field) => field.trim())
          .filter((field) => field.length > 0);
        const missing = ["content", "id", "title"].filter(
          (required) => !requestedFields.includes(required)
        );
        if (missing.length > 0) {
          throw new Error(
            `search_passages requires ${missing.join(", ")} in paperless_filters.fields: ` +
              "without 'content' there is no text to window, and without 'id' and 'title' " +
              "a passage cannot be identified or read back. Omit 'fields' to receive everything."
          );
        }
      }
      // Each hit arrives WITH its full stored content, so cap the fetch at the
      // number of passages actually returned -- but ONLY when the caller has not
      // already asked for a page size. Injecting a first-class page_size beside
      // paperless_filters.page_size makes buildDocumentQueryString throw
      // "Duplicate filter 'page_size'" before any request is made, so a caller
      // who passed only the filter form would get an error about a value they
      // never set twice.
      const explicitPageSize =
        args.page_size ?? (args.paperless_filters && args.paperless_filters["page_size"]);
      const docsResponse = await api.getDocuments(
        buildDocumentQueryString({
          ...filterArgs,
          query: args.query,
          ...(explicitPageSize === undefined ? { page_size: maxPassages } : {}),
        })
      );
      const passages = (docsResponse.results || [])
        .slice(0, maxPassages)
        .map((doc) =>
          buildSearchPassage(doc, terms, window, doc.__search_hit__)
        );
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              query: args.query,
              total_hits: docsResponse.count,
              passages,
            }),
          },
        ],
      };
    })
  );

  server.tool(
    "get_document",
    "Get a specific document by ID with full details including correspondent, document type, tags, and custom fields. Note: Document content is excluded from results by default. Use 'get_document_content' to retrieve content when needed.",
    {
      id: z.number(),
    },
    { ...READ_ONLY, title: "Get document" },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const doc = await api.getDocument(args.id);
      return convertDocsWithNames(doc, api);
    })
  );

  server.tool(
    "get_document_content",
    "Get the text content of a specific document by ID. Use this when you need to read or analyze the actual document text.",
    {
      id: z.number(),
    },
    { ...READ_ONLY, title: "Get document content" },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const doc = await api.getDocument(args.id);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              id: doc.id,
              title: doc.title,
              content: doc.content,
            }),
          },
        ],
      };
    })
  );

  server.tool(
    "search_documents",
    "Deprecated compatibility wrapper for full-text document search. Use 'query_documents' with the 'query' argument for new integrations. Note: Document content is excluded from results by default. Use 'get_document_content' to retrieve content when needed.",
    SEARCH_DOCUMENTS_ARGS_SHAPE,
    { ...READ_ONLY, title: "Search documents" },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      return executeDocumentQuery(api, args);
    })
  );

  server.tool(
    "download_document",
    "Download a document file by ID. Returns a paperless:// resource URI; read the resource to fetch the file content.",
    {
      id: z.number().int().positive(),
      original: z.boolean().optional(),
    },
    { ...READ_ONLY, title: "Download document" },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const uri = buildDocumentResourceUri(args.id, {
        original: args.original,
      });
      return {
        content: [
          // Legacy clients surface only content[].text and drop resource blocks
          // entirely, so the URI is repeated here to stay reachable (issue #134).
          { type: "text", text: uri },
          {
            type: "resource",
            resource: {
              uri,
              // MCP SDK 1.11 embedded resources require text or blob. Keep the
              // existing resource-shaped tool result while making resources/read
              // the canonical place for the large binary payload.
              text: "",
              mimeType: "application/octet-stream",
            },
          },
        ],
      };
    })
  );

  server.tool(
    "get_document_thumbnail",
    "Get a document thumbnail (image preview) by ID. Returns a paperless:// resource URI; read the resource to fetch the image content.",
    {
      id: z.number().int().positive(),
    },
    { ...READ_ONLY, title: "Get document thumbnail" },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const uri = buildThumbnailResourceUri(args.id);
      return {
        content: [
          // See download_document above: the URI is repeated as text for legacy
          // clients that drop resource blocks.
          { type: "text", text: uri },
          {
            type: "resource",
            resource: {
              uri,
              // See download_document above: the binary thumbnail is fetched
              // lazily through resources/read instead of embedded here.
              text: "",
              mimeType: "image/webp",
            },
          },
        ],
      };
    })
  );

  server.tool(
    "update_document",
    "Update a specific document with new values (title, correspondent, document type, storage path, tags, custom fields, and more). Top-level fields you omit are left unchanged. IMPORTANT: custom_fields is the exception — see its parameter description; it replaces the document's entire custom-field set.",
    {
      id: z.number().describe("The ID of the document to update"),
      title: z
        .string()
        .max(128)
        .optional()
        .describe("The new title for the document (max 128 characters)"),
      correspondent: z
        .number()
        .int()
        .nullable()
        .optional()
        .describe("The ID of the correspondent to assign"),
      document_type: z
        .number()
        .int()
        .nullable()
        .optional()
        .describe("The ID of the document type to assign"),
      storage_path: z
        .number()
        .int()
        .nullable()
        .optional()
        .describe("The ID of the storage path to assign"),
      tags: z
        .array(z.number())
        .optional()
        .describe("Array of tag IDs to assign to the document"),
      content: z
        .string()
        .optional()
        .describe("The raw text content of the document (used for searching)"),
      created: z
        .string()
        .optional()
        .describe("The creation date in YYYY-MM-DD format"),
      archive_serial_number: z
        .number()
        .optional()
        .describe("The archive serial number (0-4294967295)"),
      owner: z
        .number()
        .int()
        .nullable()
        .optional()
        .describe("The ID of the user who owns the document"),
      custom_fields: z
        .array(
          z.object({
            field: z.number().describe("The custom field ID"),
            value: z
              .union([
                z.string(),
                z.number(),
                z.boolean(),
                z.array(z.number()),
                z.null(),
              ])
              .describe(CUSTOM_FIELD_VALUE_DESCRIPTION),
          })
        )
        .optional()
        .describe(
          "Custom field values for the document. ⚠️ REPLACES the document's entire custom-field set — any field not included here will be CLEARED. To update or add a single field without losing the others, first call get_document to read the existing custom_fields, then pass the full merged array. To add/set fields additively without fetching, use bulk_edit_documents with method 'modify_custom_fields' instead."
        ),
    },
    { ...DESTRUCTIVE, title: "Update document" },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const { id, ...updateData } = args;

      validateCustomFields(updateData.custom_fields);
      updateData.custom_fields = await resolveSelectCustomFieldValues(
        api,
        updateData.custom_fields,
        "stored"
      );

      const response = await api.updateDocument(id, updateData);

      return convertDocsWithNames(response, api);
    })
  );
}
