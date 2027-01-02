import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { safeParseJson, safeParseJsonRecord } from "@openclaw/normalization-core";
import {
  asNullableObjectRecord as readRecord,
  asNullableRecord,
} from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { readNodePermissionRequest } from "../../../../packages/gateway-protocol/src/node-permissions.js";
import {
  unwrapToolCallForDisplay,
  unwrapToolResultTextForDisplay,
} from "../../../../src/agents/tool-display-call.js";
import {
  extractCanvasFromDetails,
  extractCanvasFromText,
} from "../../../../src/chat/canvas-render.js";
import {
  isToolCallContentType,
  isToolErrorOutput,
  readToolErrorFlag,
  isToolResultContentType,
  resolveToolUseId,
} from "../../../../src/chat/tool-content.js";
import { readBrowserTabTarget } from "../../components/browser/browser-target.ts";
import type { ToolCard, ToolCardOutcome, ToolOutputMetadata } from "./chat-types.ts";
import { getMessageDerivations } from "./message-derivations.ts";
import { isToolResultMessage } from "./message-normalizer.ts";
import { readPreparedActivity } from "./tool-call-grouping.ts";
import { readLiveDiffStat, readLiveToolOutput } from "./tool-live-output.ts";

export type ToolPreview = NonNullable<ToolCard["preview"]>;
export type CanvasToolPreview = Extract<ToolPreview, { kind: "canvas" }>;
export type { ToolCardOutput } from "./tool-live-output.ts";

const projectedStopNames = Symbol("projectedStopNames");
type ProjectedToolMessage = Record<string, unknown> & {
  [projectedStopNames]?: ReadonlyMap<string, string>;
};

export function withProjectedStopName(
  message: ProjectedToolMessage,
  callId: string,
  name: string,
): Record<string, unknown> {
  const names = new Map(message[projectedStopNames]);
  names.set(callId, name);
  return { ...message, [projectedStopNames]: names };
}

function readToolStreamResult(message: Record<string, unknown>) {
  return readRecord(
    Array.isArray(message.content)
      ? message.content.find((item) => isToolResultContentType(readRecord(item)?.type))
      : undefined,
  );
}

export function readToolStreamCanvasPreview(
  message: Record<string, unknown> | undefined,
): CanvasToolPreview | undefined {
  if (!message) {
    return undefined;
  }
  const result = readToolStreamResult(message);
  return result
    ? extractToolCanvasPreview(result.details ?? message.details, extractToolText(result))
    : undefined;
}

function resolveTranscriptMessageId(message: Record<string, unknown>): string | undefined {
  return (
    readNonBlankString(message.messageId) ??
    readNonBlankString(asNullableRecord(message["__openclaw"])?.id)
  );
}

function readToolOutputMetadata(value: unknown): ToolOutputMetadata | undefined {
  const metadata = asNullableRecord(asNullableRecord(value)?.["__openclaw"]);
  const output = asNullableRecord(metadata?.toolOutput);
  return (output?.source === "provider-response" || output?.source === "execution") &&
    output.modelInput === "unverified"
    ? {
        source: output.source,
        modelInput: output.modelInput,
        ...(output.outcome === "unknown" ? { outcome: "unknown" as const } : {}),
        ...(output.captureTruncated === true ? { captureTruncated: true as const } : {}),
      }
    : undefined;
}

function normalizeContent(content: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(content)) {
    return [];
  }
  return content.filter((entry): entry is Record<string, unknown> => readRecord(entry) !== null);
}

function coerceArgs(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  const trimmed = value.trim();
  return trimmed.startsWith("{") || trimmed.startsWith("[")
    ? (safeParseJson(trimmed) ?? value)
    : value;
}

function extractToolText(item: Record<string, unknown>): string | undefined {
  if (typeof item.text === "string") {
    return item.text;
  }
  if (typeof item.content === "string") {
    return item.content;
  }
  if (Array.isArray(item.content)) {
    const parts = item.content.flatMap((entry) => {
      const text = readRecord(entry)?.text;
      return typeof text === "string" ? [text] : [];
    });
    if (parts.length > 0) {
      return parts.join("\n");
    }
  }
  return undefined;
}

function readToolExitCode(...values: unknown[]): number | undefined {
  for (const value of values) {
    const record = readRecord(value);
    const exitCode = record?.exitCode ?? record?.exit_code;
    if (typeof exitCode === "number" && Number.isInteger(exitCode)) {
      return exitCode;
    }
  }
  return undefined;
}

export function isToolCardSkipped(card: ToolCard): boolean {
  if (card.activity) {
    return card.activity.status === "skipped";
  }
  const details = readRecord(card.details);
  return (
    (card.live !== true || card.completed === true) &&
    details?.status === "skipped" &&
    details.deniedReason === "steering"
  );
}

export function isToolCardError(card: ToolCard): boolean {
  if (isToolCardSkipped(card)) {
    return false;
  }
  if (card.activity) {
    return card.activity.status === "failed";
  }
  const canInferFailure = card.live !== true || card.completed === true;
  return card.isError ?? (canInferFailure && isToolErrorOutput(card.outputText));
}

export function resolveToolCardOutcome(
  card: ToolCard,
  runActive: boolean | undefined,
): ToolCardOutcome {
  if (isToolCardSkipped(card)) {
    return "skipped";
  }
  if (card.toolOutput?.outcome === "unknown") {
    return isToolCardError(card) ? "failed" : "unknown";
  }
  if (card.activity?.unpairedCall) {
    return runActive === true && card.live === true && card.completed !== true
      ? "running"
      : "unrecorded";
  }
  if (card.activity) {
    const { status, phase } = card.activity;
    if (status === "failed" || status === "blocked") {
      return status;
    }
    if (status === "completed") {
      return "succeeded";
    }
    return runActive === true &&
      card.live === true &&
      (status === "running" || (phase !== "end" && card.completed !== true))
      ? "running"
      : "unknown";
  }
  if (isToolCardError(card)) {
    return "failed";
  }
  if (runActive === true && card.live === true && card.completed !== true) {
    return "running";
  }
  if (card.completed === true || (card.live !== true && card.outputText !== undefined)) {
    return "succeeded";
  }
  return "unrecorded";
}

function readSessionSendResult(card: ToolCard) {
  return {
    ...asNullableRecord(card.details),
    ...safeParseJsonRecord(unwrapToolResultTextForDisplay(card.outputText ?? "")),
  };
}

export function resolveSessionSendState(card: ToolCard, outcome: ToolCardOutcome) {
  const result = readSessionSendResult(card);
  if (
    (outcome === "failed" || outcome === "succeeded") &&
    result.sentBeforeError === true &&
    (result.status === "timeout" || result.status === "error")
  ) {
    return result.status === "timeout" ? "replyTimedOut" : "queued";
  }
  if (outcome === "failed" && result.notSent === true) {
    return "failed";
  }
  if (outcome !== "succeeded" && outcome !== "unknown") {
    return outcome === "running" ? "sending" : "send";
  }
  const unread = result.status === "accepted" && result.targetDisposition === "steered";
  if (result.status === "queued" || unread) {
    return "queued";
  }
  if (result.status === "ok" || result.status === "no_reply" || result.status === "accepted") {
    return "sent";
  }
  if (outcome === "unknown" || result.status !== "started") {
    return "send";
  }
  return asNullableRecord(result.retained)?.acceptance === "not_accepted" ? "deferred" : "queued";
}

export function readSentSessionMessage(card: ToolCard) {
  const call = unwrapToolCallForDisplay(card);
  if (call.name.trim().toLowerCase() !== "sessions_send") {
    return undefined;
  }
  const args = asNullableRecord(call.args);
  const text = readNonBlankString(args?.message);
  const result = readSessionSendResult(card);
  const state = resolveSessionSendState(card, resolveToolCardOutcome(card, true));
  if (!text || !readNonBlankString(result.status) || state === "send" || state === "sending") {
    return undefined;
  }
  const requestedKey = normalizeOptionalString(args?.sessionKey);
  const sessionKey = normalizeOptionalString(result.sessionKey) ?? requestedKey;
  const label = requestedKey ? undefined : normalizeOptionalString(args?.label);
  return sessionKey
    ? {
        text,
        state,
        runId: readNonBlankString(result.runId),
        error: state === "failed" ? readNonBlankString(result.error) : undefined,
        recipient: { sessionKey, ...(label ? { label } : {}) },
        hasReply: Boolean(readNonBlankString(result.reply)),
      }
    : undefined;
}

export function isShownAsMessage(card: ToolCard): boolean {
  const sent = readSentSessionMessage(card);
  return sent ? !sent.hasReply : isRoutineWidgetReceipt(card);
}

export function isRoutineWidgetReceipt(card: ToolCard): boolean {
  const call = unwrapToolCallForDisplay(card);
  const name = call.name.trim().toLowerCase();
  const args = asNullableRecord(call.args);
  return (
    ((name === "browser" && args?.action === "requestLogin") ||
      (name === "show_widget" &&
        (card.preview?.surface === "assistant_message" ||
          (card.outputText === undefined &&
            asNullableRecord(args?.presentation)?.target !== "node_panel")))) &&
    !readNodePermissionRequest(asNullableRecord(card.details)?.permissionMissing) &&
    !isToolCardError(card) &&
    card.activity?.status !== "failed" &&
    card.activity?.status !== "blocked"
  );
}

export function projectToolCardActivityOutcome(
  outcome: ToolCardOutcome,
): Pick<NonNullable<ToolCard["activity"]>, "status" | "unpairedCall"> {
  return outcome === "unrecorded"
    ? { unpairedCall: true }
    : {
        status: outcome === "succeeded" ? "completed" : outcome === "unknown" ? undefined : outcome,
      };
}

export function extractToolPreview(outputText: string | undefined): CanvasToolPreview | undefined {
  const preview = extractCanvasFromText(outputText);
  return preview?.surface === "assistant_message"
    ? { ...preview, surface: "assistant_message" }
    : undefined;
}

function extractToolCanvasPreview(
  details: unknown,
  text: string | undefined,
): CanvasToolPreview | undefined {
  const preview = extractCanvasFromDetails(details);
  return preview?.surface === "assistant_message"
    ? { ...preview, surface: "assistant_message" }
    : extractToolPreview(text);
}

function extractToolPresentation(
  details: unknown,
  text: string | undefined,
  browserToolName: string,
): Pick<ToolCard, "preview" | "browserTab"> {
  const canvas = extractToolCanvasPreview(details, text);
  if (canvas) {
    return { preview: canvas };
  }
  const tab = asNullableRecord(asNullableRecord(details)?.browserTab);
  const target = readBrowserTabTarget(tab);
  if (browserToolName !== "browser" || !tab || !target) {
    return {};
  }
  return { browserTab: target };
}

function resolveToolCallId(
  item: Record<string, unknown>,
  message: Record<string, unknown>,
): string | undefined {
  return (
    resolveToolUseId(item) ??
    normalizeOptionalString(item.callId) ??
    normalizeOptionalString(message.toolCallId) ??
    normalizeOptionalString(message.tool_call_id) ??
    normalizeOptionalString(message.toolUseId) ??
    normalizeOptionalString(message.tool_use_id)
  );
}

function resolveToolName(item: Record<string, unknown>, message: Record<string, unknown>): string {
  return (
    normalizeOptionalString(item.name) ??
    normalizeOptionalString(message.toolName) ??
    normalizeOptionalString(message.tool_name) ??
    "tool"
  );
}

function serializeToolInput(args: unknown): string | undefined {
  if (args === undefined || args === null) {
    return undefined;
  }
  if (typeof args === "string") {
    return args;
  }
  return JSON.stringify(args, null, 2);
}

export function resolveToolCardDisplay(card: ToolCard): ToolCard {
  const call = unwrapToolCallForDisplay(card);
  return call === card ? card : { ...card, ...call, inputText: serializeToolInput(call.args) };
}

export function formatCollapsedToolSummaryText(value: string | undefined): string | undefined {
  const normalized = value?.trim().replace(/\s+/g, " ");
  if (!normalized) {
    return undefined;
  }
  const withoutConnector = normalized.replace(/^with\s+/i, "").trim();
  return withoutConnector || normalized;
}

function collapsedToolTextKey(value: string | undefined): string | undefined {
  return formatCollapsedToolSummaryText(value)
    ?.toLowerCase()
    .replace(/[\s._-]+/g, "");
}

export function formatDistinctCollapsedToolSummaryText(
  value: string | undefined,
  label: string | undefined,
): string | undefined {
  const displayValue = formatCollapsedToolSummaryText(value);
  if (!displayValue) {
    return undefined;
  }
  const valueKey = collapsedToolTextKey(displayValue);
  const labelKey = collapsedToolTextKey(label);
  return valueKey && labelKey && valueKey === labelKey ? undefined : displayValue;
}

export function formatCollapsedToolPreviewText(value: string | undefined): string | undefined {
  const normalized = formatCollapsedToolSummaryText(value);
  if (!normalized) {
    return undefined;
  }
  return truncateUtf16Safe(normalized, 120);
}

let nextPreviewRevision = 0;

function extractToolCards(message: unknown): ToolCard[] {
  const m = message as ProjectedToolMessage;
  const catalogMetadata = asNullableRecord(m["__openclaw"]);
  const catalogSource = catalogMetadata?.catalogSource === true;
  const role = typeof m.role === "string" ? m.role.toLowerCase() : "";
  const isStandaloneToolMessage =
    isToolResultMessage(message) ||
    role === "tool" ||
    role === "function" ||
    typeof m.toolName === "string" ||
    typeof m.tool_name === "string";
  const content = normalizeContent(m.content);
  const messageIsError = readToolErrorFlag(m);
  const isLiveToolStream = m["__openclawToolStreamLive"] === true;
  const liveOutput = isLiveToolStream
    ? readLiveToolOutput(m["__openclawToolStreamLiveOutput"])
    : undefined;
  const liveDiffStat = readLiveDiffStat(m["__openclawToolStreamDiffStat"]);
  const cards: ToolCard[] = [];
  const fallbackMatchedCards = new WeakSet<ToolCard>();
  const transcriptMessageId = resolveTranscriptMessageId(m);
  const messageRunId = readSessionMessageIdentity(m)?.runId ?? readNonBlankString(m.runId);
  const readResult = (
    item: Record<string, unknown>,
    browserToolName: string,
    standalone = false,
  ) => {
    const text = extractToolText(item);
    const details = item.details ?? m.details;
    const metadata = asNullableRecord(item["__openclaw"]);
    const isError =
      readToolErrorFlag(item) ?? messageIsError ?? (catalogSource ? false : undefined);
    const recordedResult = !catalogSource && text ? safeParseJsonRecord(text.trim()) : undefined;
    const bridgeDispatchStarted = catalogSource
      ? undefined
      : (asNullableRecord(details)?.bridgeDispatchStarted ?? recordedResult?.bridgeDispatchStarted);
    const exitCode = readToolExitCode(item, details, recordedResult, standalone ? undefined : m);
    const collectionErrors = item.subagentCollectionErrors ?? m.subagentCollectionErrors;
    return {
      outputText: text,
      ...(typeof collectionErrors === "number" && collectionErrors > 0
        ? { subagentCollectionErrors: collectionErrors }
        : {}),
      ...(catalogSource && metadata?.catalogTruncated === true ? { catalogTruncated: true } : {}),
      resultMessageId:
        !standalone && metadata && Object.hasOwn(metadata, "id")
          ? readNonBlankString(metadata.id)
          : catalogSource
            ? catalogMetadata?.truncated === true
              ? readNonBlankString(catalogMetadata.id)
              : undefined
            : transcriptMessageId,
      outputTruncated:
        (metadata && Object.hasOwn(metadata, "truncated") ? metadata : catalogMetadata)
          ?.truncated === true,
      toolOutput: readToolOutputMetadata(item) ?? readToolOutputMetadata(m),
      ...(details !== undefined ? { details } : {}),
      ...(isError !== undefined ? { isError } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(typeof bridgeDispatchStarted === "boolean" ? { bridgeDispatchStarted } : {}),
      ...(catalogSource ? {} : extractToolPresentation(details, text, browserToolName)),
    };
  };

  for (let index = 0; index < content.length; index++) {
    const item = content[index] ?? {};
    const isCall =
      isToolCallContentType(item.type) ||
      (typeof item.name === "string" &&
        (item.arguments != null || item.args != null || item.input != null));
    if (!isCall && !isToolResultContentType(item.type)) {
      continue;
    }
    const runId = readNonBlankString(item.runId) ?? messageRunId;
    const parentToolCallId = readNonBlankString(item.parentToolCallId);
    const callId = resolveToolCallId(item, m);
    const name = resolveToolName(item, m);
    const identity = {
      id: callId ?? `${name}:${index}`,
      ...(callId ? { callId } : {}),
      ...(runId ? { runId } : {}),
      ...(parentToolCallId ? { parentToolCallId } : {}),
      name,
      messageId: transcriptMessageId,
    };
    const details = item.details ?? m.details;
    if (isCall) {
      const args = coerceArgs(item.arguments ?? item.args ?? item.input);
      cards.push({
        ...identity,
        args,
        inputText: serializeToolInput(args),
        ...(details !== undefined ? { details } : {}),
        ...(isLiveToolStream
          ? {
              live: true,
              completed:
                m["__openclawToolStreamResultReceived"] === true ||
                m["__openclawToolStreamItemEnded"] === true,
            }
          : {}),
        ...(liveDiffStat ? { liveDiffStat } : {}),
        ...(liveOutput ? { liveOutput } : {}),
      });
      continue;
    }

    const existing =
      cards.find((card) => card.id === identity.id) ??
      cards.find(
        (card) =>
          (!callId || !card.callId) &&
          card.name === name &&
          card.outputText === undefined &&
          !fallbackMatchedCards.has(card),
      );
    const envelopeName = isStandaloneToolMessage ? resolveToolName({}, m) : undefined;
    const browserToolName =
      envelopeName && envelopeName !== "browser"
        ? envelopeName
        : (existing?.name ?? envelopeName ?? name);
    const result = readResult(item, browserToolName);
    if (existing) {
      fallbackMatchedCards.add(existing);
      existing.callId ??= callId;
      existing.runId ??= runId;
      existing.parentToolCallId ??= parentToolCallId;
      if (!isLiveToolStream) {
        existing.completed = true;
      }
      Object.assign(existing, result, {
        preview: result.preview,
        browserTab: result.browserTab,
      });
      continue;
    }
    cards.push({
      ...identity,
      completed: true,
      ...result,
    });
  }

  if (isStandaloneToolMessage && cards.length === 0) {
    const name =
      (typeof m.toolName === "string" && m.toolName) ||
      (typeof m.tool_name === "string" && m.tool_name) ||
      "tool";
    const callId = resolveToolCallId({}, m);
    cards.push({
      id: callId ?? `${resolveToolName({}, m)}:0`,
      ...(callId ? { callId } : {}),
      ...(messageRunId ? { runId: messageRunId } : {}),
      name,
      completed: isToolResultMessage(message) || role === "tool" || role === "function",
      messageId: transcriptMessageId,
      ...readResult(m, name, true),
    });
  }

  const activityByCall = new Map(
    readPreparedActivity(message)
      .filter((item) => !item.suppressChannelProgress)
      .map((item) => [item.toolCallId ?? item.itemId, item]),
  );
  let revision: number | undefined;
  for (const [index, card] of cards.entries()) {
    const stopName = card.callId ? m[projectedStopNames]?.get(card.callId) : undefined;
    if (stopName) {
      card.recordedStopName = stopName;
    }
    if (catalogSource && catalogMetadata?.catalogTruncated === true) {
      card.catalogTruncated = true;
    }
    const activity = card.callId ? activityByCall.get(card.callId) : undefined;
    if (activity) {
      card.activity = activity;
    }
    if (!card.browserTab || card.callId || card.messageId) {
      continue;
    }
    revision ??= ++nextPreviewRevision;
    card.previewRevision = `${revision}:${index}`;
  }
  return cards;
}

export function extractToolCardsCached(message: unknown): ToolCard[] {
  if (!message || typeof message !== "object") {
    return extractToolCards(message);
  }
  const facts = getMessageDerivations(message);
  const cached = facts.toolCards;
  if (cached) {
    return cached;
  }
  const cards = extractToolCards(message);
  facts.toolCards = cards;
  return cards;
}

const toolCardsByBlock = new WeakMap<object, WeakMap<object, ToolCard[]>>();

export function extractToolBlockCardsCached(
  message: Record<string, unknown>,
  block: Record<string, unknown>,
): ToolCard[] {
  let byBlock = toolCardsByBlock.get(message);
  const cached = byBlock?.get(block);
  if (cached) {
    return cached;
  }
  const cards = extractToolCards({ ...message, activity: undefined, content: [block] });
  if (!byBlock) {
    byBlock = new WeakMap();
    toolCardsByBlock.set(message, byBlock);
  }
  byBlock.set(block, cards);
  return cards;
}
