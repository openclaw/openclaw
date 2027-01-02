import {
  asOptionalObjectRecord as readObjectRecord,
  asOptionalRecord as readRecord,
} from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { readNodePermissionRequest } from "../../packages/gateway-protocol/src/node-permissions.js";
import { readMcpConnectAction } from "../agents/mcp-connect-action.js";
import { isExecLikeToolName } from "../agents/tool-error-summary.js";
import { readAutomationToolCreation } from "../chat/automation-job-result.js";
import { extractCanvasFromDetails, extractCanvasFromText } from "../chat/canvas-render.js";
import { isToolCallContentType, isToolResultContentType } from "../chat/tool-content.js";
import { unwrapSearchProse } from "../security/external-content.js";
import {
  MAX_TOOL_APPROVAL_REVIEWS,
  normalizeToolApprovalReview,
} from "../shared/tool-approval-reviews.js";
import {
  isAssistantInternalReasoningContentType,
  truncateChatHistoryText,
} from "./chat-display-projection.helpers.js";
import { projectPluginInlineView } from "./chat-display-projection.inline-view.js";

function isDisplayRouteIdentifier(value: unknown, maxChars: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxChars &&
    value.trim() === value
  );
}

export function isToolHistoryBlockType(type: unknown): boolean {
  if (typeof type !== "string") {
    return false;
  }
  const normalized = type.trim();
  return isToolCallContentType(normalized) || isToolResultContentType(normalized);
}

export function isToolResultHistoryBlockType(type: unknown): boolean {
  return typeof type === "string" && isToolResultContentType(type.trim());
}

function readPreviewUrl(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 2_048 ? value : undefined;
}

function readPreviewText(value: unknown, maxChars: number): string | undefined {
  return typeof value === "string" ? truncateUtf16Safe(value, maxChars) : undefined;
}

const WEB_SOURCE_PREVIEW_KEYS = [
  "externalContent",
  "spill",
  "kind",
  "results",
  "citations",
  "status",
  "url",
  "finalUrl",
  "title",
  "text",
] as const;

export function withoutWebSourcePreview(details: unknown): unknown {
  const record = readRecord(details);
  if (!record || !readRecord(record.externalContent)) {
    return details;
  }
  const rest = { ...record };
  for (const key of WEB_SOURCE_PREVIEW_KEYS) {
    delete rest[key];
  }
  return Object.keys(rest).length > 0 ? rest : undefined;
}

export function webFetchPreviewDetails(details: Record<string, unknown>): Record<string, unknown> {
  const path = readRecord(details.spill)?.path;
  if (typeof path !== "string" || readRecord(details.externalContent)?.source !== "web_fetch") {
    return details;
  }
  const { spill: _spill, ...preview } = details;
  const text = preview.text;
  if (typeof text === "string" && text.endsWith("]")) {
    const footer = text.lastIndexOf("\n\n[Showing truncated web_fetch content. ");
    if (text === `[Full output: ${path}]`) {
      delete preview.text;
    } else if (footer >= 0 && text.slice(footer).includes(`Full output: ${path}.`)) {
      preview.text = text.slice(0, footer);
    }
  }
  return preview;
}

function projectWebSourcePreview(
  details: Record<string, unknown>,
  maxChars: number,
): { fields: Record<string, unknown>; truncated: boolean } | undefined {
  const stamp = readRecord(details.externalContent);
  const source = stamp?.source;
  if (
    stamp?.untrusted !== true ||
    stamp.wrapped !== true ||
    (source !== "web_fetch" && source !== "web_search")
  ) {
    return undefined;
  }
  const fields: Record<string, unknown> = {
    externalContent: {
      untrusted: true,
      source,
      wrapped: true,
      ...(typeof stamp.provider === "string" && stamp.provider.length <= 64
        ? { provider: stamp.provider }
        : {}),
    },
  };
  const record = webFetchPreviewDetails(details);
  if (record.spill !== undefined) {
    fields.spill = true;
  }
  if (source === "web_search") {
    if (record.kind !== "results" && record.kind !== "answer") {
      return { fields, truncated: false };
    }
    fields.kind = record.kind;
    const key = record.kind === "results" ? "results" : "citations";
    const rows = record[key];
    fields[key] = (Array.isArray(rows) ? rows : []).slice(0, 20).flatMap((value) => {
      const row = readRecord(value);
      const url = readPreviewUrl(row?.url ?? (key === "citations" ? value : undefined));
      if (!url) {
        return [];
      }
      return [
        {
          url,
          ...(typeof row?.title === "string"
            ? { title: truncateUtf16Safe(unwrapSearchProse(row.title), 512) }
            : {}),
          ...(key === "results" && typeof row?.snippet === "string"
            ? { snippet: truncateUtf16Safe(unwrapSearchProse(row.snippet), 1_024) }
            : {}),
        },
      ];
    });
    return { fields, truncated: false };
  }
  const url = readPreviewUrl(record.url);
  const finalUrl = readPreviewUrl(record.finalUrl);
  if (typeof record.status !== "number" || !url || !finalUrl) {
    return { fields, truncated: false };
  }
  const text =
    typeof record.text === "string" ? truncateChatHistoryText(record.text, maxChars) : undefined;
  Object.assign(fields, {
    status: record.status,
    url,
    finalUrl,
    ...(typeof record.title === "string" ? { title: readPreviewText(record.title, 512) } : {}),
    ...(text ? { text: text.text } : {}),
  });
  return { fields, truncated: text?.truncated ?? false };
}

export function projectToolResultDetails(
  details: unknown,
  maxChars: number,
  invocation: Record<string, unknown> = {},
): { details: Record<string, unknown> | undefined; truncated: boolean } {
  const record = readRecord(details);
  if (!record) {
    return { details: undefined, truncated: false };
  }
  const projected: Record<string, unknown> = {};
  const name = invocation.toolName ?? invocation.name;
  if (
    typeof name === "string" &&
    isExecLikeToolName(name) &&
    (record.host === "gateway" || isDisplayRouteIdentifier(record.nodeId, 4 + 48 * 9)) &&
    (record.status === "running" || record.status === "completed" || record.status === "failed")
  ) {
    if (record.host === "gateway") {
      projected.host = record.host;
    } else {
      projected.nodeId = record.nodeId;
    }
    projected.status = record.status;
  }
  if (typeof name === "string" && isExecLikeToolName(name) && record.status === "running") {
    projected.status = record.status;
  }
  if (name === "browser" && (record.browserDownload === true || readRecord(record.download))) {
    projected.browserDownload = true;
  }
  const event = invocation.isError === false ? readAutomationToolCreation(name, record) : undefined;
  if (event) {
    projected.automationCreation = event;
  }
  const inline = projectPluginInlineView(record, invocation);
  if (inline) {
    projected.pluginView = inline;
  }
  const browserTab = readRecord(record.browserTab);
  if (
    isDisplayRouteIdentifier(browserTab?.targetId, 128) &&
    isDisplayRouteIdentifier(browserTab?.profile, 128) &&
    ((browserTab?.target === "host" && browserTab.node === undefined) ||
      (browserTab?.target === "node" && isDisplayRouteIdentifier(browserTab.node, 256)))
  ) {
    projected.browserTab = {
      targetId: browserTab.targetId,
      profile: browserTab.profile,
      target: browserTab.target,
      ...(browserTab.target === "node" ? { node: browserTab.node } : {}),
      ...(typeof browserTab.url === "string"
        ? { url: truncateUtf16Safe(browserTab.url, 2_048) }
        : {}),
      ...(typeof browserTab.title === "string"
        ? { title: truncateUtf16Safe(browserTab.title, 512) }
        : {}),
    };
  }
  let truncated = false;
  const webPreview = projectWebSourcePreview(record, maxChars);
  if (webPreview) {
    Object.assign(projected, webPreview.fields);
    truncated ||= webPreview.truncated;
  }
  for (const key of ["exitCode", "durationMs"] as const) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      projected[key] = value;
    }
  }
  if (typeof record.cwd === "string") {
    const cwd = truncateChatHistoryText(record.cwd, maxChars);
    projected.cwd = cwd.text;
    truncated ||= cwd.truncated;
  }
  if (isDisplayRouteIdentifier(record.sessionKey, maxChars)) {
    projected.sessionKey = record.sessionKey;
  }
  for (const key of ["ok", "changed", "created", "timedOut", "bridgeDispatchStarted"] as const) {
    if (typeof record[key] === "boolean") {
      projected[key] = record[key];
    }
  }
  if (record.code === "SYSTEM_RUN_DENIED") {
    projected.code = record.code;
  }
  if (typeof record.diff === "string" && record.diff.trim()) {
    const diff = truncateChatHistoryText(record.diff, maxChars);
    projected.diff = diff.text;
    truncated ||= diff.truncated;
  }
  if (Array.isArray(record.approvalReviews)) {
    const reviews = record.approvalReviews
      .slice(-MAX_TOOL_APPROVAL_REVIEWS)
      .flatMap((review) => normalizeToolApprovalReview(review) ?? []);
    if (reviews.length > 0) {
      projected.approvalReviews = reviews;
    }
  }
  const connect = readMcpConnectAction({ details: record });
  if (connect) {
    projected.mcpConnect = connect;
  }
  const permissionMissing = readNodePermissionRequest(record.permissionMissing);
  if (permissionMissing) {
    projected.permissionMissing = permissionMissing;
  }
  const reviewOutcome = record.approvalReviewOutcome;
  if (reviewOutcome === "approved" || reviewOutcome === "denied" || reviewOutcome === "reviewing") {
    projected.approvalReviewOutcome = reviewOutcome;
  }
  const preview = extractCanvasFromDetails(record);
  if (preview?.mcpApp && preview.viewId) {
    projected.mcpAppPreview = {
      kind: "canvas",
      view: {
        id: preview.viewId,
        ...(preview.url ? { url: preview.url } : {}),
        ...(preview.title ? { title: preview.title } : {}),
      },
      presentation: {
        target: "assistant_message",
        ...(preview.title ? { title: preview.title } : {}),
        ...(preview.preferredHeight ? { preferred_height: preview.preferredHeight } : {}),
        ...(preview.sandbox ? { sandbox: preview.sandbox } : {}),
      },
      mcpApp: preview.mcpApp,
    };
  }
  return { details: Object.keys(projected).length > 0 ? projected : undefined, truncated };
}

export function isToolResultEnvelope(message: Record<string, unknown>): boolean {
  const role = typeof message.role === "string" ? message.role.toLowerCase() : "";
  if (role === "toolresult" || role === "tool_result" || role === "tool" || role === "function") {
    return true;
  }
  const hasToolId =
    typeof message.toolCallId === "string" ||
    typeof message.tool_call_id === "string" ||
    typeof message.toolUseId === "string" ||
    typeof message.tool_use_id === "string";
  const hasToolName = typeof message.toolName === "string" || typeof message.tool_name === "string";
  if (!hasToolId || !hasToolName) {
    return false;
  }
  const content = Array.isArray(message.content) ? message.content : [];
  return !content.some((block) => {
    const type = readObjectRecord(block)?.type;
    return typeof type === "string" && isToolCallContentType(type.trim());
  });
}

export function messageHasToolResultShape(message: Record<string, unknown>): boolean {
  return (
    isToolResultEnvelope(message) ||
    (Array.isArray(message.content) &&
      message.content.some((block) => isToolResultHistoryBlockType(readObjectRecord(block)?.type)))
  );
}

export function extractChatHistoryBlockText(message: unknown): string | undefined {
  const entry = readObjectRecord(message);
  if (!entry) {
    return undefined;
  }
  if (typeof entry.content === "string") {
    return entry.content;
  }
  if (typeof entry.text === "string") {
    return entry.text;
  }
  if (!Array.isArray(entry.content)) {
    return undefined;
  }
  const textParts = entry.content
    .map((block) => readObjectRecord(block)?.text)
    .filter((value): value is string => typeof value === "string");
  return textParts.length > 0 ? textParts.join("\n") : undefined;
}

function extractChatHistoryCanvasPreview(message: Record<string, unknown>) {
  const direct = extractCanvasFromDetails(message.details);
  if (direct) {
    return direct;
  }
  if (!Array.isArray(message.content)) {
    return undefined;
  }
  for (const block of message.content) {
    const preview = extractCanvasFromDetails(readRecord(block)?.details);
    if (preview) {
      return preview;
    }
  }
  return undefined;
}

type ChatCanvasPreview = {
  preview: NonNullable<ReturnType<typeof extractCanvasFromText>>;
  rawText: string | null;
};

export type ChatCanvasBlock = ChatCanvasPreview & { type: "canvas" };

export function extractChatToolResultCanvasPreview(
  message: unknown,
): ChatCanvasPreview | undefined {
  const entry = Array.isArray(message) ? { content: message } : readRecord(message);
  if (!entry) {
    return undefined;
  }
  const detailsPreview = extractChatHistoryCanvasPreview(entry);
  const text = detailsPreview ? undefined : extractChatHistoryBlockText(entry);
  const preview = detailsPreview ?? extractCanvasFromText(text);
  return preview ? { preview, rawText: detailsPreview ? null : (text ?? null) } : undefined;
}

export function appendChatCanvasBlocks<T>(
  content: readonly T[],
  previews: readonly ChatCanvasPreview[],
): Array<T | ChatCanvasBlock> {
  const baseContent: Array<T | ChatCanvasBlock> = [...content];
  for (const { preview, rawText } of previews) {
    const alreadyPresent = baseContent.some((block) => {
      const typed = readObjectRecord(block);
      const existing = typed?.type === "canvas" ? readObjectRecord(typed.preview) : undefined;
      return Boolean(
        existing &&
        ((existing.viewId && existing.viewId === preview.viewId) ||
          (existing.url && existing.url === preview.url)),
      );
    });
    if (!alreadyPresent) {
      baseContent.push({ type: "canvas", preview, rawText });
    }
  }
  return baseContent;
}

export function appendChatCanvasBlocksToMessage(
  message: Record<string, unknown> | undefined,
  previews: readonly ChatCanvasPreview[],
): Record<string, unknown> | undefined {
  if (!message || previews.length === 0) {
    return message;
  }
  const content = Array.isArray(message.content)
    ? message.content
    : typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : typeof message.text === "string"
        ? [{ type: "text", text: message.text }]
        : [];
  return { ...message, content: appendChatCanvasBlocks(content, previews) };
}

function messageContainsToolHistoryContent(entry: Record<string, unknown>): boolean {
  if (
    typeof entry.toolCallId === "string" ||
    typeof entry.tool_call_id === "string" ||
    typeof entry.toolName === "string" ||
    typeof entry.tool_name === "string"
  ) {
    return true;
  }
  if (!Array.isArray(entry.content)) {
    return false;
  }
  return entry.content.some((block) => isToolHistoryBlockType(readObjectRecord(block)?.type));
}

function readToolHistoryCanvasPreviews(entry: Record<string, unknown>): ChatCanvasPreview[] {
  if (typeof entry.role !== "string" || entry.role.toLowerCase() !== "assistant") {
    const preview = extractChatToolResultCanvasPreview(entry);
    return preview ? [preview] : [];
  }
  return (Array.isArray(entry.content) ? entry.content : []).flatMap((block) => {
    const result = readObjectRecord(block);
    const preview = isToolResultHistoryBlockType(result?.type)
      ? extractChatToolResultCanvasPreview(result)
      : undefined;
    return preview ? [preview] : [];
  });
}

function isReasoningOnlyMessage(entry: Record<string, unknown>): boolean {
  return (
    Array.isArray(entry.content) &&
    entry.content.length > 0 &&
    entry.content.every((block) =>
      isAssistantInternalReasoningContentType(readObjectRecord(block)?.type),
    )
  );
}

export function isChatCanvasPreviewPending(
  messages: readonly unknown[],
  initiallyPending = false,
): boolean {
  let pending = initiallyPending;
  for (const message of messages) {
    const entry = readObjectRecord(message);
    if (!entry) {
      continue;
    }
    if (messageContainsToolHistoryContent(entry)) {
      pending ||= readToolHistoryCanvasPreviews(entry).length > 0;
    } else if (
      typeof entry.role === "string" &&
      entry.role.toLowerCase() === "assistant" &&
      !isReasoningOnlyMessage(entry)
    ) {
      pending = false;
    }
  }
  return pending;
}

export function augmentChatHistoryWithCanvasBlocks(messages: unknown[]): unknown[] {
  if (messages.length === 0) {
    return messages;
  }
  const next = [...messages];
  let changed = false;
  let lastAssistantIndex = -1;
  let lastRenderableAssistantIndex = -1;
  let thinkingFallbackIndex = -1;
  const pending: ChatCanvasPreview[] = [];
  for (let index = 0; index < next.length; index++) {
    const entry = readObjectRecord(next[index]);
    if (!entry) {
      continue;
    }
    const role = typeof entry.role === "string" ? entry.role.toLowerCase() : "";
    if (role === "assistant") {
      lastAssistantIndex = index;
      if (messageContainsToolHistoryContent(entry)) {
        pending.push(...readToolHistoryCanvasPreviews(entry));
      } else {
        lastRenderableAssistantIndex = index;
        const reasoningOnly = isReasoningOnlyMessage(entry);
        if (pending.length > 0 && !reasoningOnly) {
          next[index] = appendChatCanvasBlocksToMessage(entry, pending);
          pending.length = 0;
          thinkingFallbackIndex = -1;
          changed = true;
        } else if (pending.length > 0 && thinkingFallbackIndex < 0) {
          thinkingFallbackIndex = index;
        }
      }
      continue;
    }
    if (!messageContainsToolHistoryContent(entry)) {
      if (role === "user" && thinkingFallbackIndex >= 0) {
        next[thinkingFallbackIndex] = appendChatCanvasBlocksToMessage(
          readRecord(next[thinkingFallbackIndex]),
          pending,
        );
        pending.length = 0;
        thinkingFallbackIndex = -1;
        changed = true;
      }
      continue;
    }
    pending.push(...readToolHistoryCanvasPreviews(entry));
  }
  if (pending.length > 0) {
    const targetIndex =
      lastRenderableAssistantIndex >= 0 ? lastRenderableAssistantIndex : lastAssistantIndex;
    if (targetIndex >= 0) {
      next[targetIndex] = appendChatCanvasBlocksToMessage(readRecord(next[targetIndex]), pending);
      changed = true;
    }
  }
  return changed ? next : messages;
}
