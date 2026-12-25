import {
  asOptionalObjectRecord as readObjectRecord,
  asOptionalRecord as readRecord,
} from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { readMcpConnectAction } from "../agents/mcp-connect-action.js";
import {
  isToolCallDispatcherName,
  stripOpenClawMcpToolPrefix,
} from "../agents/tool-display-call.js";
import { isExecLikeToolName } from "../agents/tool-error-summary.js";
import { readAutomationToolCreation } from "../chat/automation-job-result.js";
import { extractCanvasFromDetails, extractCanvasFromText } from "../chat/canvas-render.js";
import {
  readBroadcastTargets,
  readMessageDeliveryEvidence,
  sessionSendErrorDisposition,
  singleSendStatus,
} from "../chat/message-delivery-receipt.js";
import { isToolCallContentType, isToolResultContentType } from "../chat/tool-content.js";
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

function projectOperationReceipt(
  toolName: unknown,
  details: Record<string, unknown>,
  projected: Record<string, unknown>,
) {
  if (typeof toolName !== "string") {
    return;
  }
  const dispatched = isToolCallDispatcherName(toolName);
  const tool = dispatched ? readRecord(details.tool) : undefined;
  const calledName = dispatched ? tool?.name : toolName;
  const name = typeof calledName === "string" ? stripOpenClawMcpToolPrefix(calledName) : undefined;
  const receipt = dispatched ? readRecord(readRecord(details.result)?.details) : details;
  if (!receipt) {
    return;
  }
  const retained: Record<string, unknown> = {};
  const status = receipt.status;
  const evidence = readMessageDeliveryEvidence(receipt, name);
  const broadcastTargets = name === "message" ? readBroadcastTargets(receipt) : undefined;
  if (broadcastTargets) {
    retained.broadcastTargets = broadcastTargets;
  } else if (
    name === "exec" &&
    receipt.failurePhase === "input" &&
    receipt.bridgeDispatchStarted === false
  ) {
    retained.failurePhase = "input";
    retained.bridgeDispatchStarted = false;
  } else if (name === "memory_store" || name === "memory_forget") {
    const action = receipt.action;
    if (name === "memory_forget" && receipt.found === 0) {
      retained.found = 0;
    } else if (
      name === "memory_forget"
        ? action === "deleted" || action === "candidates" || action === "not_found"
        : action === "created" || action === "already_present" || action === "rejected"
    ) {
      retained.action = action;
    } else {
      return;
    }
  } else if (evidence === "unknown") {
    retained.status = "error";
    retained.middlewareError = true;
  } else if (evidence === "identified") {
    retained.hasMessageId = true;
  } else if (evidence === "sent") {
    retained.ok = true;
    retained.deliveryStatus = "sent";
  } else if (name === "message") {
    const fact = readRecord(receipt.messageDelivery);
    const channel = singleSendStatus(receipt);
    if (status === "suppressed" || status === "delivery_queued" || status === "blocked") {
      retained.status = status;
    } else if (status === "review_pending" && receipt.delivered === false) {
      retained.status = status;
      retained.delivered = false;
      if (typeof receipt.reviewId === "string" && receipt.reviewId.length <= 128) {
        retained.reviewId = receipt.reviewId;
      }
    }
    if (channel) {
      retained.deliveryStatus = channel;
    } else if (
      fact &&
      (fact.status === "settled" ||
        fact.status === "failed" ||
        fact.status === "suppressed" ||
        fact.status === "dryRun")
    ) {
      retained.messageDelivery = {
        status: fact.status,
        ...(fact.status === "settled" && fact.partialDelivery === true
          ? { partialDelivery: true }
          : {}),
      };
    } else if (!retained.status) {
      return;
    }
  } else if (name === "sessions_send") {
    if (status === "accepted" && readRecord(receipt.replyWait)?.status === "unavailable") {
      retained.replyWait = { status: "unavailable" };
    } else if (status === "error") {
      const disposition = sessionSendErrorDisposition(receipt);
      const acceptance = readRecord(receipt.selfHold)?.acceptance;
      if (acceptance === "uncertain" || acceptance === "not_accepted") {
        retained.selfHold = { acceptance };
      } else if (disposition) {
        retained.targetDisposition = disposition;
      }
      if (receipt.sentBeforeError === true) {
        retained.sentBeforeError = true;
      }
    } else if (
      status === "started" &&
      readRecord(receipt.retained)?.acceptance === "not_accepted"
    ) {
      retained.retained = { acceptance: "not_accepted" };
    } else if (status === "timeout" && receipt.sentBeforeError === true) {
      retained.sentBeforeError = true;
    } else if (
      status !== "ok" &&
      status !== "no_reply" &&
      status !== "accepted" &&
      status !== "queued" &&
      status !== "forbidden" &&
      status !== "blocked"
    ) {
      return;
    }
    retained.status = status;
  } else if (
    (name === "conversations_send" || name === "conversations_turn") &&
    (status === "sent" ||
      status === "queued" ||
      status === "suppressed" ||
      status === "unknown" ||
      status === "blocked" ||
      (name === "conversations_turn" && (status === "replied" || status === "timeout")))
  ) {
    retained.status = status;
  } else {
    return;
  }
  if (dispatched) {
    projected.tool = { name };
    projected.result = { details: retained };
  } else {
    Object.assign(projected, retained);
  }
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
  const name = invocation.toolName ?? invocation.tool_name ?? invocation.name;
  projectOperationReceipt(name, record, projected);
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
  for (const key of ["ok", "changed", "created", "bridgeDispatchStarted"] as const) {
    if (typeof record[key] === "boolean") {
      projected[key] = record[key];
    }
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
        for (const block of Array.isArray(entry.content) ? entry.content : []) {
          const result = readObjectRecord(block);
          const preview = isToolResultHistoryBlockType(result?.type)
            ? extractChatToolResultCanvasPreview(result)
            : undefined;
          if (preview) {
            pending.push(preview);
          }
        }
      } else {
        lastRenderableAssistantIndex = index;
        const reasoningOnly =
          Array.isArray(entry.content) &&
          entry.content.length > 0 &&
          entry.content.every((block) =>
            isAssistantInternalReasoningContentType(readObjectRecord(block)?.type),
          );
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
    const preview = extractChatToolResultCanvasPreview(entry);
    if (!preview) {
      continue;
    }
    pending.push(preview);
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
