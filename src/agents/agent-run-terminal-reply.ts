import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import {
  scanReasoningTags,
  stripReasoningTagsFromMarkdown,
} from "../../packages/markdown-core/src/reasoning-tags-batch.js";
import { stripHeartbeatToken } from "../auto-reply/heartbeat.js";
import type { ReplyPayload } from "../auto-reply/reply-payload.js";
import { stripInternalMetadataForDisplay } from "../auto-reply/reply/display-text-sanitize.js";
import { stripMixedSilentReplyTokens } from "../auto-reply/reply/mixed-silent-reply-tokens.js";
import { readTaggedReplyControl } from "../auto-reply/reply/tagged-reply-control.js";
import { isSilentReplyText } from "../auto-reply/tokens.js";
import { normalizeAgentRunRouteChange } from "./agent-run-terminal-receipt.js";
import type { AgentRunTerminalReplySnapshot } from "./agent-run-terminal-reply.types.js";

const AGENT_RUN_TERMINAL_REPLY_MAX_CHARS = 4_096;

function isMessageToolNotCalledTerminalReply(
  reply: AgentRunTerminalReplySnapshot | undefined,
): boolean {
  return reply?.disposition === "empty" && reply.code === "message-tool-not-called";
}

export function sanitizeAgentRunTerminalReply(rawText: string): AgentRunTerminalReplySnapshot {
  const visibleText = stripInternalMetadataForDisplay(rawText).trim();
  const text = truncateWithMarker(visibleText, AGENT_RUN_TERMINAL_REPLY_MAX_CHARS, {
    marker: "…",
    reserve: 1,
    trimEnd: true,
  });
  if (!text) {
    return { disposition: "empty" };
  }
  return { disposition: "visible", text: Buffer.from(text, "utf16le").toString("utf16le") };
}

export type PreparedAgentRunTerminalReply = {
  text: string;
  terminalReply: AgentRunTerminalReplySnapshot;
};

export function filterAgentRunTerminalPayloadsForPresentation(params: {
  payloads: ReplyPayload[] | undefined;
}): ReplyPayload[] | undefined {
  if (!params.payloads) {
    return params.payloads;
  }
  return params.payloads.filter((payload) => {
    const text = payload.text;
    if (!text) {
      return true;
    }
    const presentation = stripHeartbeatToken(text, { mode: "message" });
    const hasMedia =
      payload.mediaUrls?.some((mediaUrl) => mediaUrl.trim()) === true ||
      Boolean(payload.mediaUrl?.trim());
    return !(presentation.shouldSkip && !hasMedia);
  });
}

const TRAILING_SILENT_REPLY_LINE = /[\r\n]\s*NO_REPLY\s*$/iu;

export function prepareAgentRunReplyText(rawText: string): string | undefined {
  if (isSilentReplyText(rawText)) {
    return undefined;
  }
  return stripMixedSilentReplyTokens(rawText) ?? rawText.replace(TRAILING_SILENT_REPLY_LINE, "");
}

export function endsWithSilentReplyLine(rawText: string | undefined): boolean {
  return (
    rawText !== undefined &&
    (isSilentReplyText(rawText) || TRAILING_SILENT_REPLY_LINE.test(rawText))
  );
}

function isHeartbeatOnlyText(text: string): boolean {
  const stripped = stripHeartbeatToken(text, { mode: "message" });
  return stripped.didStrip && stripped.shouldSkip;
}

export function isHeartbeatOnlyReplyText(rawText: string | undefined): boolean {
  if (!rawText) {
    return false;
  }
  const tagged = readTaggedReplyControl(rawText);
  if (tagged) {
    return tagged.text !== undefined && isHeartbeatOnlyText(tagged.text);
  }
  if (isHeartbeatOnlyText(rawText)) {
    return true;
  }
  const lastClose = scanReasoningTags(rawText).tags.findLast((tag) => tag.isClose);
  return (
    lastClose !== undefined &&
    isHeartbeatOnlyReplyText(rawText.slice(lastClose.index + lastClose.text.length)) &&
    isHeartbeatOnlyText(stripReasoningTagsFromMarkdown(rawText, { mode: "strict", scope: "all" }))
  );
}

function isSilentAfterClosedReasoning(rawText: string): boolean {
  const lastClose = scanReasoningTags(rawText).tags.findLast((tag) => tag.isClose);
  return (
    lastClose !== undefined &&
    isSilentReplyText(rawText.slice(lastClose.index + lastClose.text.length)) &&
    isSilentReplyText(stripReasoningTagsFromMarkdown(rawText, { mode: "strict", scope: "all" }))
  );
}

export function prepareAgentRunTerminalReply(params: {
  rawText?: string;
}): PreparedAgentRunTerminalReply {
  const rawText = params.rawText ?? "";
  const tagged = readTaggedReplyControl(rawText);
  const text = tagged
    ? tagged.text
    : isSilentAfterClosedReasoning(rawText)
      ? undefined
      : prepareAgentRunReplyText(rawText);
  return {
    text: text ?? "",
    terminalReply:
      text === undefined ? { disposition: "silent" } : sanitizeAgentRunTerminalReply(text),
  };
}

export function normalizeAgentRunTerminalReplySnapshot(
  value: unknown,
): AgentRunTerminalReplySnapshot | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const disposition = value.disposition;
  if (disposition === "silent") {
    return { disposition };
  }
  if (disposition === "empty") {
    if (value.code === "message-tool-not-called") {
      return { disposition, code: "message-tool-not-called" };
    }
    return { disposition };
  }
  if (disposition !== "visible") {
    return undefined;
  }
  const rawText = value.text;
  if (typeof rawText !== "string") {
    return undefined;
  }
  const snapshot = sanitizeAgentRunTerminalReply(rawText);
  if (snapshot.disposition === "visible") {
    const modelRouteChange = normalizeAgentRunRouteChange(value.modelRouteChange);
    if (modelRouteChange) {
      snapshot.modelRouteChange = modelRouteChange;
    }
  }
  return snapshot;
}

export function mergeAgentRunTerminalReplySnapshot(
  existing: AgentRunTerminalReplySnapshot | undefined,
  incoming: AgentRunTerminalReplySnapshot | undefined,
): AgentRunTerminalReplySnapshot | undefined {
  if (!incoming || isMessageToolNotCalledTerminalReply(existing)) {
    return existing;
  }
  if (
    !existing ||
    isMessageToolNotCalledTerminalReply(incoming) ||
    existing.disposition === "empty"
  ) {
    return incoming;
  }
  return incoming.disposition === "empty" ? existing : incoming;
}
