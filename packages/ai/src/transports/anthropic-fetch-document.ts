import type {
  DocumentBlockParam,
  MessageParam,
  WebFetchToolResultBlockParam,
  WebFetchToolResultErrorCode,
} from "@anthropic-ai/sdk/resources/messages.js";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

const maxFetchDocumentBytes = 64 * 1024;
const omittedBody =
  "[OpenClaw omitted this fetched document from replay because it exceeded the document byte budget.]";
const omittedSource = Object.freeze({
  type: "text",
  media_type: "text/plain",
  data: omittedBody,
} as const);
const encoder = new TextEncoder();
const fetchErrors = new Set<string>([
  "invalid_tool_input",
  "url_too_long",
  "url_not_allowed",
  "url_not_in_prior_context",
  "url_not_accessible",
  "unsupported_content_type",
  "too_many_requests",
  "max_uses_exceeded",
  "unavailable",
  "content_too_large",
] satisfies WebFetchToolResultErrorCode[]);
function isFetchError(value: unknown): value is WebFetchToolResultErrorCode {
  return typeof value === "string" && fetchErrors.has(value);
}
export const createFetchDocumentBudget = () => ({ remaining: maxFetchDocumentBytes });
function readDocument(
  value: unknown,
  budget: ReturnType<typeof createFetchDocumentBudget>,
): DocumentBlockParam | undefined {
  if (
    !isRecord(value) ||
    value.type !== "document" ||
    !isRecord(value.source) ||
    typeof value.source.data !== "string" ||
    !(value.title == null || typeof value.title === "string") ||
    !(
      value.citations == null ||
      (isRecord(value.citations) && typeof value.citations.enabled === "boolean")
    )
  ) {
    return undefined;
  }
  const {
    source: { type, media_type, data },
    title,
    citations,
  } = value;
  if (
    !(type === "base64" && media_type === "application/pdf") &&
    !(type === "text" && media_type === "text/plain")
  ) {
    return undefined;
  }
  const bytes =
    data.length > budget.remaining
      ? Infinity
      : type === "base64"
        ? data.length
        : encoder.encode(data).byteLength;
  const fits = bytes <= budget.remaining;
  budget.remaining = Math.max(0, budget.remaining - (fits ? bytes : omittedBody.length));
  return {
    type: "document",
    source: !fits
      ? omittedSource
      : type === "base64"
        ? { type, media_type: "application/pdf", data }
        : { type: "text", media_type: "text/plain", data },
    ...(title !== undefined ? { title } : {}),
    ...(citations === null
      ? { citations: null }
      : isRecord(citations) && typeof citations.enabled === "boolean"
        ? { citations: { enabled: citations.enabled } }
        : {}),
  };
}
export function pausedFetchResult(
  block: WebFetchToolResultBlockParam,
): WebFetchToolResultBlockParam {
  return block.content.type === "web_fetch_result" && block.content.content.source === omittedSource
    ? {
        ...block,
        content: { type: "web_fetch_tool_result_error", error_code: "content_too_large" },
      }
    : block;
}

export function readFetchResultContent(
  value: unknown,
  budget: ReturnType<typeof createFetchDocumentBudget>,
): WebFetchToolResultBlockParam["content"] | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (value.type === "web_fetch_tool_result_error" && isFetchError(value.error_code)) {
    return { type: value.type, error_code: value.error_code };
  }
  if (
    value.type !== "web_fetch_result" ||
    typeof value.url !== "string" ||
    !(value.retrieved_at == null || typeof value.retrieved_at === "string")
  ) {
    return undefined;
  }
  const content = readDocument(value.content, budget);
  return content
    ? {
        type: value.type,
        url: value.url,
        content,
        ...(value.retrieved_at !== undefined ? { retrieved_at: value.retrieved_at } : {}),
      }
    : undefined;
}

export function readFetchHistory(messages: MessageParam[]) {
  const documents: (string | undefined)[] = [];
  const calls = new Set<string>();
  for (const { content } of messages) {
    if (!Array.isArray(content)) {
      continue;
    }
    for (const block of content) {
      if (block.type === "document") {
        documents.push(undefined);
      }
      if (block.type === "tool_result" && Array.isArray(block.content)) {
        for (const nested of block.content) {
          if (nested.type === "document") {
            documents.push(undefined);
          }
        }
      }
      if (block.type === "server_tool_use" && block.name === "web_fetch") {
        calls.add(block.id);
      }
      if (block.type === "web_fetch_tool_result") {
        calls.delete(block.tool_use_id);
        if (block.content.type === "web_fetch_result") {
          documents.push(block.content.url);
        }
      }
    }
  }
  return { documents, calls };
}
