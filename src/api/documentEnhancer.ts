import { CallToolResult } from "@modelcontextprotocol/sdk/types";
import { PaperlessAPI } from "./PaperlessAPI";
import { Document, DocumentsResponse } from "./types";
import { NamedItem } from "./utils";

interface CustomField {
  field: number;
  name: string;
  value: string | number | boolean | object | null;
}

export interface EnhancedDocument
  extends Omit<
    Document,
    "correspondent" | "document_type" | "tags" | "custom_fields"
  > {
  correspondent: NamedItem | null;
  document_type: NamedItem | null;
  tags: NamedItem[];
  custom_fields: CustomField[];
  /**
   * Length of the document's stored text, in characters.
   *
   * Present exactly when the response carried a `content` string, which the
   * enhancer then strips. That is not specific to `get_document`: Paperless
   * returns `content` on list and query responses too, so those carry the field
   * as well. What decides it is the RESPONSE, not the endpoint -- and when a
   * caller narrows the fetch with `paperless_filters.fields` to exclude
   * `content`, the field is absent rather than 0.
   *
   * Absent therefore means "this response did not carry the text", never
   * "the document is empty". Reporting 0 instead would be a claim a caller
   * could act on and be wrong about.
   */
  content_length?: number;
}

export async function convertDocsWithNames(
  document: Document,
  api: PaperlessAPI
): Promise<CallToolResult>;
export async function convertDocsWithNames(
  documentsResponse: DocumentsResponse,
  api: PaperlessAPI
): Promise<CallToolResult>;
export async function convertDocsWithNames(
  input: Document | DocumentsResponse,
  api: PaperlessAPI
): Promise<CallToolResult> {
  if ("results" in input) {
    const { all, results, ...paginationMeta } = input;
    const enhancedResults = await enhanceDocumentsArray(results || [], api);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ...paginationMeta,
            results: enhancedResults,
          }),
        },
      ],
    };
  }

  if (!input) {
    return {
      content: [
        {
          type: "text",
          text: "No document found",
        },
      ],
    };
  }
  const [enhanced] = await enhanceDocumentsArray([input], api);
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(enhanced),
      },
    ],
  };
}

async function enhanceDocumentsArray(
  documents: Document[],
  api: PaperlessAPI
): Promise<Omit<EnhancedDocument, 'content'>[]> {
  if (!documents?.length) {
    return [];
  }

  const [correspondents, documentTypes, tags, customFields] = await Promise.all(
    [
      api.getCorrespondents(undefined, documents.flatMap(doc => doc.correspondent ? [doc.correspondent] : [])),
      api.getDocumentTypes(documents.flatMap(doc => doc.document_type ? [doc.document_type] : [])),
      api.getTags(documents.flatMap(doc => doc.tags || [])),
      api.getCustomFields(documents.flatMap(doc => (doc.custom_fields || []).map(field => field.field))),
    ]
  );

  const correspondentMap = new Map(
    correspondents.results.map((c) => [c.id, c.name])
  );
  const documentTypeMap = new Map(
    documentTypes.results.map((dt) => [dt.id, dt.name])
  );
  const tagMap = new Map(tags.results.map((tag) => [tag.id, tag.name]));
  const customFieldMap = new Map(
    customFields.results.map((cf) => [cf.id, cf.name])
  );

  return documents
    .map((doc) => {
      const { content, ...docWithoutContent } = doc;
      // Content is deliberately excluded (the whole point of the enhancer),
      // but its size is metadata callers need to plan bounded reads, so it
      // survives the strip as content_length. The condition is whether THIS
      // response carried `content`, not which endpoint produced it: Paperless
      // returns content on list and query responses as well as on detail, so
      // those carry the field too. A caller who excluded `content` with
      // `paperless_filters.fields` gets no field at all -- which is the honest
      // answer, since 0 would claim an empty document.
      const contentLength =
        typeof content === "string" ? content.length : undefined;
      return contentLength === undefined
        ? docWithoutContent
        : { ...docWithoutContent, content_length: contentLength };
    })
    .map((doc) => ({
      ...doc,
      correspondent: doc.correspondent
        ? {
            id: doc.correspondent,
            name:
              correspondentMap.get(doc.correspondent) ||
              String(doc.correspondent),
          }
        : null,
      document_type: doc.document_type
        ? {
            id: doc.document_type,
            name:
              documentTypeMap.get(doc.document_type) || String(doc.document_type),
          }
        : null,
      tags: Array.isArray(doc.tags)
        ? doc.tags.map((tagId) => ({
            id: tagId,
            name: tagMap.get(tagId) || String(tagId),
          }))
        : doc.tags,
      custom_fields: Array.isArray(doc.custom_fields)
        ? doc.custom_fields.map((field) => ({
            field: field.field,
            name: customFieldMap.get(field.field) || String(field.field),
            value: field.value,
          }))
        : doc.custom_fields,
    }));
}
