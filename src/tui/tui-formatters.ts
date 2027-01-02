import { asOptionalObjectRecord as asMessageRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { hasTerminalControl } from "../../packages/terminal-core/src/safe-text.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { appendReplyMediaFailures, type ReplyMediaFailure } from "../auto-reply/reply-payload.js";
import { stripLeadingInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
import type { SessionGoal } from "../config/sessions/types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isImageMediaFact, readPersistedMediaFacts } from "../media/media-facts.js";
import { formatRawAssistantErrorForUi } from "../shared/assistant-error-format.js";
import { extractAssistantPhaseText } from "../shared/chat-message-content.js";
import { formatTokenCount } from "../utils/token-format.js";
import { readTuiImages } from "./tui-images.js";
import type { SessionInfo } from "./tui-types.js";

const REPLACEMENT_CHAR_RE = /\uFFFD/g;
const RENDER_CONTROL_CHARS_RE = new RegExp(
  String.raw`[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]`,
  "g",
);
const BINARY_LINE_REPLACEMENT_THRESHOLD = 12;
const MAX_TUI_ABORT_DIAGNOSTIC_LENGTH = 160;
const RTL_SCRIPT_RE = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
const BIDI_CONTROL_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const BIDI_CONTROL_GLOBAL_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const RTL_ISOLATE_START = "\u2067";
const RTL_ISOLATE_END = "\u2069";

export function formatTuiFooter(params: {
  agentLabel: string;
  sessionLabel: string;
  sessionInfo: SessionInfo;
  thinkingLevel?: string | null;
  deliver: boolean;
  literalModel?: boolean;
}): string {
  const { sessionInfo } = params;
  const rawModel = sessionInfo.model ?? "";
  const model =
    (params.literalModel ? rawModel.trim() : splitTrailingAuthProfile(rawModel).model) || "unknown";
  const thinkingLevel = params.thinkingLevel?.trim();
  const fastLabel =
    sessionInfo.fastMode === "auto" || sessionInfo.fastMode === "ultrafast"
      ? `fast:${sessionInfo.fastMode}`
      : sessionInfo.fastMode === true
        ? "fast"
        : null;
  const verbose = sessionInfo.verboseLevel ?? "off";
  const trace = sessionInfo.traceLevel ?? "off";
  const reasoning = sessionInfo.reasoningLevel ?? "off";
  const traceLabel = trace === "raw" ? "trace:raw" : trace === "on" ? "trace" : null;
  const reasoningLabel =
    reasoning === "on" ? "reasoning" : reasoning === "stream" ? "reasoning:stream" : null;
  const footer = [
    `agent ${params.agentLabel}`,
    `session ${params.sessionLabel}`,
    thinkingLevel && thinkingLevel !== "off" ? `${model} ${thinkingLevel}` : model,
    formatGoalFooter(sessionInfo.goal),
    fastLabel,
    verbose !== "off" ? `verbose ${verbose}` : null,
    traceLabel,
    reasoningLabel,
    `deliver:${params.deliver ? "on" : "off"}`,
    formatTokens(sessionInfo.totalTokens ?? null, sessionInfo.contextTokens ?? null),
  ]
    .filter(Boolean)
    .join(" | ");
  return sanitizeRenderableLine(footer);
}

export function sanitizeTerminalControlsAndBinary(text: string): string {
  const withoutControlChars = stripAnsi(text).replace(RENDER_CONTROL_CHARS_RE, "");
  const withoutBidiControls = BIDI_CONTROL_RE.test(withoutControlChars)
    ? withoutControlChars.replace(BIDI_CONTROL_GLOBAL_RE, "")
    : withoutControlChars;
  return withoutBidiControls.includes("\uFFFD")
    ? withoutBidiControls
        .split("\n")
        .map((line) => redactBinaryLikeLine(line))
        .join("\n")
    : withoutBidiControls;
}

export function isTerminalSafeAutocompleteValue(value: string): boolean {
  return !hasTerminalControl(value) && !BIDI_CONTROL_RE.test(value);
}

function redactBinaryLikeLine(line: string): string {
  const replacementCount = (line.match(REPLACEMENT_CHAR_RE) || []).length;
  if (
    replacementCount >= BINARY_LINE_REPLACEMENT_THRESHOLD &&
    replacementCount * 2 >= line.length
  ) {
    return "[binary data omitted]";
  }
  return line;
}

export function isolateRtlRenderedLine(line: string): string {
  if (!RTL_SCRIPT_RE.test(line) || !RTL_SCRIPT_RE.test(stripAnsi(line))) {
    return line;
  }
  const padding = line.match(/^(\s*)(.*\S)(\s*)$/u);
  if (!padding) {
    return line;
  }
  return `${padding[1]}${RTL_ISOLATE_START}${padding[2]}${RTL_ISOLATE_END}${padding[3]}`;
}

function applyRtlIsolation(text: string): string {
  if (!RTL_SCRIPT_RE.test(text)) {
    return text;
  }
  return text
    .split("\n")
    .map((line) =>
      RTL_SCRIPT_RE.test(line) ? `${RTL_ISOLATE_START}${line}${RTL_ISOLATE_END}` : line,
    )
    .join("\n");
}

export function sanitizeRenderableText(text: string): string {
  return applyRtlIsolation(sanitizeTerminalControlsAndBinary(text));
}

export function sanitizeRenderableLine(text: string, preserveSpaces = false): string {
  const safe = sanitizeTerminalControlsAndBinary(text);
  const line = preserveSpaces ? safe.replace(/[^\S ]+/gu, " ") : safe.replace(/\s+/gu, " ").trim();
  return applyRtlIsolation(line.trim() ? line : "");
}

export function formatTuiErrorMessage(error: unknown): string {
  return sanitizeRenderableText(formatErrorMessage(error));
}

export function formatTuiAbortDiagnostic(value: string | undefined): string | undefined {
  const diagnostic = sanitizeRenderableText(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return diagnostic
    ? diagnostic.length > MAX_TUI_ABORT_DIAGNOSTIC_LENGTH
      ? `${truncateUtf16Safe(diagnostic, MAX_TUI_ABORT_DIAGNOSTIC_LENGTH - 1)}…`
      : diagnostic
    : undefined;
}

export function resolveFinalAssistantText(params: {
  finalText?: string | null;
  errorMessage?: string | null;
  message?: unknown;
}) {
  const contentText =
    (params.finalText?.trim() && params.finalText) ||
    (params.errorMessage?.trim() ? formatRawAssistantErrorForUi(params.errorMessage) : "");
  return formatTuiAssistantContent(params.message, contentText) || "(no output)";
}

export function composeThinkingAndContent(params: {
  thinkingText?: string;
  contentText?: string;
  showThinking?: boolean;
}) {
  const thinkingText = params.showThinking ? (params.thinkingText?.trim() ?? "") : "";
  const contentText = params.contentText?.trim() ?? "";
  return thinkingText
    ? `[thinking]\n${thinkingText}${contentText ? `\n\n${contentText}` : ""}`
    : contentText;
}

type TuiAttachmentKind = "image" | "audio" | "video" | "file" | "media";

const TUI_ATTACHMENT_BLOCK_KINDS: Readonly<Record<string, TuiAttachmentKind>> = {
  image: "image",
  input_image: "image",
  image_url: "image",
  audio: "audio",
  video: "video",
  file: "file",
  document: "file",
};

function resolveTuiAttachmentBlockKind(block: Record<string, unknown>): TuiAttachmentKind | null {
  const type = typeof block.type === "string" ? block.type : "";
  const directKind = TUI_ATTACHMENT_BLOCK_KINDS[type];
  if (directKind) {
    return directKind;
  }
  if (type !== "attachment") {
    return null;
  }
  const attachment = asMessageRecord(block.attachment);
  const declaredKind = attachment?.kind;
  if (declaredKind === "image" || declaredKind === "sticker") {
    return "image";
  }
  if (declaredKind === "audio" || declaredKind === "video") {
    return declaredKind;
  }
  const mimeKind =
    typeof attachment?.mimeType === "string" ? attachment.mimeType.split("/", 1)[0] : "";
  return mimeKind === "image" || mimeKind === "audio" || mimeKind === "video" ? mimeKind : "file";
}

export function isTuiAssistantAttachmentBlock(block: unknown): boolean {
  const entry = asMessageRecord(block);
  return entry ? resolveTuiAttachmentBlockKind(entry) !== null : false;
}

function resolvePersistedTuiAttachmentKind(
  fact: NonNullable<ReturnType<typeof readPersistedMediaFacts>>[number],
): TuiAttachmentKind {
  if (isImageMediaFact(fact)) {
    return "image";
  }
  if (fact.kind === "audio" || fact.kind === "video") {
    return fact.kind;
  }
  return "file";
}

function formatTuiAssistantContent(message: unknown, contentText: string): string {
  const record = asMessageRecord(message);
  const content = record?.content;
  const failures: ReplyMediaFailure[] = [];
  const contentAttachments: string[] | undefined = contentText ? undefined : [];
  for (const block of Array.isArray(content) ? content : []) {
    const entry = asMessageRecord(block);
    if (contentAttachments && entry) {
      const kind = resolveTuiAttachmentBlockKind(entry);
      if (kind) {
        contentAttachments.push(`Attached ${kind}`);
      }
    }
    const attachment =
      entry?.type === "attachment_error" ? asMessageRecord(entry.attachment) : undefined;
    const code = attachment?.code;
    const kind = attachment?.kind;
    if (
      (code === "file-not-found" ||
        code === "unsupported-format" ||
        code === "delivery-failed" ||
        code === "invalid-reference") &&
      (kind === "image" || kind === "audio" || kind === "video" || kind === "document")
    ) {
      failures.push({
        code,
        ...(code === "delivery-failed" && attachment?.reason === "hardlink"
          ? { reason: "hardlink" as const }
          : {}),
        kind,
        label: `${kind === "document" ? "file" : kind} attachment`,
      });
    }
  }
  let text = contentText || contentAttachments?.join("\n") || "";
  if (!text && record) {
    const persistedAttachments = (readPersistedMediaFacts(record) ?? [])
      .filter((fact) => fact.path || fact.url || fact.contentType || fact.kind)
      .map((fact) => `Attached ${resolvePersistedTuiAttachmentKind(fact)}`);
    text = persistedAttachments.join("\n");
    if (!text) {
      const legacyMedia = [
        ...(typeof record.mediaUrl === "string" && record.mediaUrl.trim() ? [record.mediaUrl] : []),
        ...(Array.isArray(record.mediaUrls)
          ? record.mediaUrls.filter((value) => typeof value === "string" && value.trim())
          : []),
      ];
      text = legacyMedia.map(() => "Attached media").join("\n");
    }
  }
  return appendReplyMediaFailures(text, failures) ?? "";
}

function formatAssistantErrorFromRecord(record: Record<string, unknown>): string {
  if (record.stopReason !== "error") {
    return "";
  }
  const errorMessage = typeof record.errorMessage === "string" ? record.errorMessage : "";
  return formatRawAssistantErrorForUi(errorMessage);
}

function collectBlockStrings(content: unknown, type: string, key = type): string[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const rec = block as Record<string, unknown>;
    const value = rec[key];
    if (rec.type === type && typeof value === "string") {
      parts.push(value);
    }
  }
  return parts;
}

export function extractThinkingFromMessage(message: unknown): string {
  return collectBlockStrings(asMessageRecord(message)?.content, "thinking").join("\n").trim();
}

export function extractContentFromMessage(message: unknown): string {
  const record = asMessageRecord(message);
  if (!record) {
    return "";
  }
  const { content } = record;

  if (record.role === "assistant") {
    if (typeof content === "string") {
      return content.trim();
    }
    if (Array.isArray(content)) {
      const text = (extractAssistantPhaseText(record) ?? "").trim();
      const pairingQr = extractPairingQrTerminalText(record);
      return (
        [text, pairingQr].filter(Boolean).join("\n\n") || formatAssistantErrorFromRecord(record)
      );
    }
  }

  if (typeof content === "string") {
    return sanitizeRenderableText(content).trim();
  }

  const parts = collectBlockStrings(content, "text").map(sanitizeRenderableText);
  if (parts.length > 0) {
    return parts.join("\n").trim();
  }
  return formatAssistantErrorFromRecord(record);
}

function extractPairingQrTerminalText(record: Record<string, unknown>): string {
  return collectBlockStrings(record.content, "openclaw_pairing_qr", "terminalText")
    .map((text) => sanitizeRenderableText(text).trim())
    .filter(Boolean)
    .join("\n\n");
}

function extractTextBlocks(content: unknown, opts?: { includeThinking?: boolean }): string {
  if (typeof content === "string") {
    return sanitizeRenderableText(content).trim();
  }
  const textParts = collectBlockStrings(content, "text").map(sanitizeRenderableText);
  const thinkingParts =
    opts?.includeThinking === true
      ? collectBlockStrings(content, "thinking").map(sanitizeRenderableText)
      : [];

  return composeThinkingAndContent({
    thinkingText: thinkingParts.join("\n"),
    contentText: textParts.join("\n"),
    showThinking: opts?.includeThinking ?? false,
  });
}

function extractUserAttachmentText(record: Record<string, unknown>, includeImages = true): string {
  const attachments: string[] = [];
  if (Array.isArray(record.content)) {
    for (const block of record.content) {
      const entry = asMessageRecord(block);
      if (!includeImages && entry && resolveTuiAttachmentBlockKind(entry) === "image") {
        attachments.push("");
        continue;
      }
      if (entry?.type === "image") {
        attachments.push("Attached image");
      } else if (entry?.type === "attachment") {
        const attachment = asMessageRecord(entry.attachment);
        const label =
          typeof attachment?.label === "string"
            ? sanitizeRenderableText(attachment.label).trim()
            : "";
        attachments.push(
          label && label !== "Attached file" ? `Attached file: ${label}` : "Attached file",
        );
      }
    }
  }
  if (attachments.length > 0) {
    return attachments.filter(Boolean).join("\n");
  }

  return (readPersistedMediaFacts(record) ?? [])
    .filter((fact) => fact.path || fact.url || fact.contentType || fact.kind)
    .filter((fact) => includeImages || !isImageMediaFact(fact))
    .map((fact) => (isImageMediaFact(fact) ? "Attached image" : "Attached file"))
    .join("\n");
}

export function extractTextFromMessage(
  message: unknown,
  opts?: { includeThinking?: boolean; includeAttachments?: boolean; imagePreviewLimit?: number },
): string {
  const record = asMessageRecord(message);
  if (!record) {
    return "";
  }
  if (record.role === "assistant") {
    const visible = sanitizeRenderableText(extractAssistantPhaseText(record) ?? "").trim();
    const pairingQr = extractPairingQrTerminalText(record);
    const contentText =
      [visible, pairingQr].filter(Boolean).join("\n\n") || formatAssistantErrorFromRecord(record);
    return composeThinkingAndContent({
      thinkingText: opts?.includeThinking ? extractThinkingFromMessage(record) : "",
      contentText:
        opts?.includeAttachments !== false
          ? formatTuiAssistantContent(record, contentText)
          : contentText,
      showThinking: opts?.includeThinking ?? false,
    });
  }
  const text = extractTextBlocks(record.content, opts);
  if (text) {
    if (record.role === "user" || record.command === true) {
      const visible = stripLeadingInboundMetadata(text);
      const attached =
        record.role === "user" && record.command !== true && opts?.includeAttachments !== false
          ? extractUserAttachmentText(record, false)
          : "";
      const body = attached ? `${visible}\n${attached}` : visible;
      const limit = opts?.imagePreviewLimit;
      if (limit === undefined || record.command === true || opts?.includeAttachments === false) {
        return body;
      }
      const { images, omitted } = readTuiImages(record);
      return body + "\nAttached image".repeat(omitted + Math.max(0, images.length - limit));
    }
    return text;
  }

  if (record.role === "user") {
    return extractUserAttachmentText(record);
  }

  return formatAssistantErrorFromRecord(record);
}

export function extractTuiAbortedText(message: unknown, includeThinking: boolean): string {
  return extractTextFromMessage(message, { includeThinking, includeAttachments: false });
}

export function isCommandMarkedMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  return (message as Record<string, unknown>).command === true;
}

function formatTokens(total?: number | null, context?: number | null) {
  const totalLabel = total == null ? "?" : formatTokenCount(total);
  if (context == null) {
    return `tokens ${totalLabel}`;
  }
  const pct =
    typeof total === "number" && context > 0
      ? Math.min(999, Math.round((total / context) * 100))
      : null;
  return `tokens ${totalLabel}/${formatTokenCount(context)}${pct !== null ? ` (${pct}%)` : ""}`;
}

function formatGoalFooter(goal?: SessionGoal): string | null {
  if (!goal) {
    return null;
  }
  const usage =
    goal.tokenBudget === undefined
      ? goal.tokensUsed > 0
        ? formatTokenCount(goal.tokensUsed)
        : null
      : `${formatTokenCount(goal.tokensUsed)}/${formatTokenCount(goal.tokenBudget)}`;
  const suffix = usage ? ` (${usage})` : "";
  switch (goal.status) {
    case "active":
      return `Pursuing goal${suffix}`;
    case "paused":
      return "Goal paused (/goal resume)";
    case "blocked":
      return "Goal blocked (/goal resume)";
    case "usage_limited":
      return "Goal hit usage limits (/goal resume)";
    case "budget_limited":
      return `Goal unmet${suffix}`;
    case "complete":
      return `Goal achieved${suffix}`;
  }
  return null;
}

export function formatContextUsageLine(params: {
  total?: number | null;
  context?: number | null;
  remaining?: number | null;
  percent?: number | null;
}) {
  const totalLabel = typeof params.total === "number" ? formatTokenCount(params.total) : "?";
  const ctxLabel = typeof params.context === "number" ? formatTokenCount(params.context) : "?";
  const pct = typeof params.percent === "number" ? Math.min(999, Math.round(params.percent)) : null;
  const remainingLabel =
    typeof params.remaining === "number" ? `${formatTokenCount(params.remaining)} left` : null;
  const pctLabel = pct !== null ? `${pct}%` : null;
  const extra = [remainingLabel, pctLabel].filter(Boolean).join(", ");
  return `tokens ${totalLabel}/${ctxLabel}${extra ? ` (${extra})` : ""}`;
}

export function formatPrimitiveString(value: unknown, fallback = ""): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return fallback;
}
