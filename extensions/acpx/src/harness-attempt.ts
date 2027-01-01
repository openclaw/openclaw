import { randomUUID } from "node:crypto";
import type {
  AcpPermissionHandler,
  AcpRuntimeOptions,
  AcpRuntimeEvent as AcpxRuntimeEvent,
  AcpRuntimeTurnInput as AcpxRuntimeTurnInput,
} from "acpx/runtime";
import {
  consumeAcpTurnStream,
  createAcpToolTracker,
  createLazyAcpElicitationHandler,
} from "openclaw/plugin-sdk/acp-runtime";
import {
  convertToLlm,
  estimateTokens,
  IMAGE_BLOCK_TOKENS,
  serializeConversation,
  shouldCompact,
} from "openclaw/plugin-sdk/agent-core";
import {
  buildCurrentInboundPrompt,
  createAgentHarnessAttemptLifecycle,
  isAgentHarnessThinkLevelClampAllowed,
  makeZeroUsageSnapshot,
  normalizeThinkLevel,
  selectSupportedThinkingLevel,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  AgentHarnessPreflightError,
  awaitAgentEndSideEffects,
  buildAgentHookContextChannelFields,
  buildEmbeddedForegroundPromptContext,
  buildHarnessVisibleReplyGuidance,
  clearActiveEmbeddedRun,
  detectAndLoadAgentHarnessPromptImages,
  emitAgentEvent,
  emitAgentEventWithAssistantSourceIfCurrent,
  formatErrorMessage,
  isSubagentSessionKey,
  resolveAttemptFsWorkspaceOnly,
  resolveBootstrapContextForRun,
  resolveAgentDir,
  resolveAgentHarnessBeforePromptBuildResult,
  resolveCompactionTimeoutMs,
  runAgentEndSideEffectsAsync,
  setActiveEmbeddedRun,
  toolPolicy,
  type AgentHarnessAttemptParamsV2,
  type EmbeddedRunAttemptResult,
  type AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  type ContextHandoffRecord,
  createNativeSessionBindingScope,
  emitContextHandoff,
  selectNativeSwitchHistory,
  withContextHandoff,
} from "openclaw/plugin-sdk/agent-harness-session-runtime";
import {
  buildSessionContext,
  type SessionEntry,
  SessionManager,
} from "openclaw/plugin-sdk/agent-sessions";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import { asPositiveFiniteNumber } from "openclaw/plugin-sdk/number-runtime";
import { ProviderAuthFailure } from "openclaw/plugin-sdk/provider-auth";
import { DEFAULT_CONTEXT_TOKENS } from "openclaw/plugin-sdk/provider-model-metadata";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "openclaw/plugin-sdk/reply-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/retry-runtime";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import {
  createSessionTurnHistory,
  hasPromptImageInput,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { findCodeRegions, isInsideCode } from "openclaw/plugin-sdk/text-chunking";
import { truncateUtf8Prefix, truncateUtf8Suffix } from "openclaw/plugin-sdk/text-utility-runtime";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { ACPX_STALE_HANDLE, AcpRuntimeError, type AcpRuntimeTurnInput } from "../runtime-api.js";
import {
  assertAgyDefaultMode,
  buildAgyContainedToolGuidance,
  isNativeAgyLaunch,
  prepareAgyContainedLaunch,
} from "./agy-contained.js";
import {
  compactedSinceLastRequest,
  lastRecordedRequestId,
  retryRequestId,
  sendAcpCompact,
} from "./harness-compact.js";
import { readAcpSelectOption } from "./harness-config-option.js";
import { harnessSessionKey } from "./harness-session-key.js";
import { createAcpToolCallProjection } from "./harness-tool-calls.js";
import { nativeBindingResource, type NativeSessionBindings } from "./native-session-binding.js";
import {
  denyPermissionOnce,
  hostCapabilityApprovals,
  resolveAcpPermissionRequest,
} from "./permission-approval.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";
import { resolveVibeMistralModelId } from "./vibe-model.js";

type ToolLoopback = NonNullable<
  Awaited<
    ReturnType<NonNullable<AgentHarnessAttemptParamsV2["hostCapabilities"]["openToolLoopback"]>>
  >
>;
type McpServers = Extract<AcpRuntimeOptions["mcpServers"], unknown[]>;
type AgentEvent = Parameters<NonNullable<AgentHarnessAttemptParamsV2["onAgentEvent"]>>[0];
type ActiveRunInjection = NonNullable<
  Parameters<typeof setActiveEmbeddedRun>[1]["messageInjectionV2"]
>;

const ACP_TOOL_NARRATION =
  'Before each tool batch, tell the user in one short sentence what you are doing next (e.g. "Checking the config first.").';

// Gemini-based ACP agents sometimes close their silent reply with Liquid tags
// ("NO_REPLY{% endraw %}"). Read that line as the plain token; core rules do the rest.
const LIQUID_ENDRAW = "{% ENDRAW %}";
const TAGGED_SILENT_LINE = /^(\s*NO_REPLY)[ \t]*\{% endraw %\}(?=[ \t]*(?:\n|$))/iu;
const plainSilentLine = (text: string) => text.replace(TAGGED_SILENT_LINE, "$1");
function mayBecomeAcpSilentText(text: string): boolean {
  const candidate = plainSilentLine(text).trimStart().toUpperCase();
  if (candidate.length <= SILENT_REPLY_TOKEN.length) {
    return SILENT_REPLY_TOKEN.startsWith(candidate);
  }
  const tail = candidate.slice(SILENT_REPLY_TOKEN.length).replace(/^[ \t]+/u, "");
  return (
    candidate.startsWith(SILENT_REPLY_TOKEN) && (!tail.trim() || LIQUID_ENDRAW.startsWith(tail))
  );
}

const log = createSubsystemLogger("acpx");
const LOOPBACK_TOOL_TITLE_PREFIXES = ["openclaw_", "mcp_openclaw_"];
const ACP_ACTIVITY_GRACE_MS = 60_000;
const ACP_QUIET_TOOL_MS = 15 * 60_000;
const ACP_FINAL_USAGE_TIMEOUT_MS = 1_000;
const CONTAINED_HOST_OWNED_TOOLS = [
  "ls",
  "read",
  "write",
  "edit",
  "apply_patch",
  "exec",
  "process",
];
const AGY_NOTICE = /(?:^|\n)⚠ ?([^\n]*?)\s*$/;
const AGY_GENERATION_FAILURE_PREFIX =
  "⚠ agent executor error: generating and executing: A response attempt was discarded due to a generation error\nOutput retries exhausted after ";
const AGY_GENERATION_FAILURE_SUFFIX = " attempts";
const AGY_UNRESOLVED_MODEL =
  /^⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M\d+: model not found$/u;
const AGY_COMPLETION_MARKER = "<!-- GOAL_COMPLETE -->";

function findAgyGenerationFailure(text: string, streaming = false) {
  const start = text.lastIndexOf("\n⚠") + 1;
  if (text[start] !== "⚠") {
    return undefined;
  }
  const notice = text.slice(start).replaceAll("\r\n", "\n").trimEnd();
  const modelUnavailable = AGY_UNRESOLVED_MODEL.test(notice);
  const [, attempts, suffix] =
    (notice.startsWith(AGY_GENERATION_FAILURE_PREFIX)
      ? /^(\d+)(.*)$/.exec(notice.slice(AGY_GENERATION_FAILURE_PREFIX.length))
      : undefined) ?? [];
  const complete = suffix === AGY_GENERATION_FAILURE_SUFFIX;
  const partial =
    streaming &&
    (AGY_GENERATION_FAILURE_PREFIX.startsWith(notice) ||
      (suffix !== undefined && AGY_GENERATION_FAILURE_SUFFIX.startsWith(suffix)));
  if ((!complete && !partial && !modelUnavailable) || isInsideCode(start, findCodeRegions(text))) {
    return undefined;
  }
  return { start, modelUnavailable, attempts: complete ? attempts : undefined };
}

function stripAgyCompletionMarker(text: string, streaming = false): string {
  const lastLineStart = text.lastIndexOf("\n") + 1;
  if (
    !text.includes(AGY_COMPLETION_MARKER) &&
    !(streaming && text.slice(lastLineStart).trimStart().startsWith("<"))
  ) {
    return text;
  }
  let codeRegions: ReturnType<typeof findCodeRegions> | undefined;
  const visible = text.replace(/^[ \t]*<[^\r\n]*(?:\r?\n|$)/gmu, (raw: string, offset: number) => {
    const line = raw.trim();
    if (
      line !== AGY_COMPLETION_MARKER &&
      !(streaming && offset === lastLineStart && AGY_COMPLETION_MARKER.startsWith(line))
    ) {
      return raw;
    }
    codeRegions ??= findCodeRegions(text);
    return isInsideCode(offset + raw.indexOf("<"), codeRegions) ? raw : "";
  });
  return visible === text ? text : visible.trimEnd();
}
const AGY_BACKEND_ERROR = /^([A-Z][A-Z_]*) \(code (\d{3})\): (.+)$/;
const AGY_VERIFICATION_REQUIRED = "Verification Required";
const AGY_INDIVIDUAL_QUOTA =
  /^Individual quota reached\.(?: Please upgrade your subscription to increase your limits\.)?(?: Resets in ((?=\d)(?:(\d{1,4})d)?(?:(\d{1,4})h)?(?:(\d{1,4})m)?(?:(\d{1,4})s)?)\.)?$/;
const AGY_RETRY_BACKOFF_MS = 2_000;
const AGY_RETRY_PROMPT = "continue";

const PART_SEPARATOR = "\n\n";
const CONTEXT_HEADER = "Conversation context before this turn:\n";
const HISTORY_OMITTED = "[Earlier conversation omitted to fit the prompt limit]";
const ATTACHMENT_EXCERPT = "[Attachment excerpt: the rest was omitted to fit the prompt limit]";
const SUMMARY_EXCERPT = "[Summary excerpt: the rest was omitted to fit the prompt limit]";
const MIN_EXCERPT_BYTES = 1_024;
const MESSAGE_EXCERPT = "[Message excerpt: the beginning was omitted to fit the prompt limit]";

type SummaryMessage = Extract<AgentMessage, { role: "compactionSummary" | "branchSummary" }>;

function isSummaryMessage(message: AgentMessage): message is SummaryMessage {
  return message.role === "compactionSummary" || message.role === "branchSummary";
}

function serializeMessages(selected: AgentMessage[]) {
  return selected.length ? serializeConversation(convertToLlm(selected)).trim() : "";
}

function serializeReplay(messages: readonly AgentMessage[]) {
  const summaries = messages.filter(isSummaryMessage);
  return {
    summaries,
    summary: serializeMessages(summaries),
    turns: messages.flatMap((message) => {
      const text = isSummaryMessage(message) ? "" : serializeMessages([message]);
      return text ? [{ message, text }] : [];
    }),
  };
}

type ClippableMessage = Extract<AgentMessage, { role: "user" | "toolResult" | "assistant" }>;

function isClippable(message: AgentMessage): message is ClippableMessage {
  return message.role === "user" || message.role === "toolResult" || message.role === "assistant";
}

function messageText(message: ClippableMessage) {
  const { content } = message;
  return typeof content === "string"
    ? content
    : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function clipMessage(message: ClippableMessage, size: number) {
  const text = `${MESSAGE_EXCERPT}\n${truncateUtf8Suffix(messageText(message), size)}`;
  return serializeMessages([
    message.role === "user"
      ? { ...message, content: text }
      : { ...message, content: [{ type: "text", text }] },
  ]);
}

function clipSummary(summary: SummaryMessage, size: number) {
  return serializeMessages([
    { ...summary, summary: `${truncateUtf8Prefix(summary.summary, size)}\n${SUMMARY_EXCERPT}` },
  ]);
}

function completeFileBlocksPrefix(text: string) {
  let depth = 0;
  let safe = 0;
  for (const match of text.matchAll(/<file\b|<\/file>/g)) {
    if (match[0] === "</file>") {
      depth -= 1;
      if (depth < 0) {
        return text.slice(0, match.index);
      }
      if (depth === 0) {
        safe = match.index + match[0].length;
      }
    } else if (depth++ === 0) {
      safe = match.index;
    }
  }
  return depth === 0 ? text : text.slice(0, safe);
}

function estimateTextTokens(text: string) {
  return estimateTokens({ role: "user", content: text, timestamp: 0 });
}

function largestFitting(length: number, fits: (size: number) => boolean) {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}

const REPLAY_PRIORITY = {
  notice: 0,
  summary: 1,
  excerpt: 2,
  newest: 3,
  newestAndSummary: 4,
} as const;

function boundReplayContext(
  replay: {
    summaries: SummaryMessage[];
    summary: string;
    turns: Array<{ message: AgentMessage; text: string }>;
  },
  maxBytes: number,
  maxTokens: number,
) {
  const join = (...parts: string[]) => parts.filter(Boolean).join(PART_SEPARATOR);
  const fits = (text: string) =>
    Buffer.byteLength(text) <= maxBytes && estimateTextTokens(text) <= maxTokens;
  const full = join(replay.summary, ...replay.turns.map((turn) => turn.text));
  if (!full || fits(full)) {
    return full ? { text: full, priority: REPLAY_PRIORITY.newestAndSummary } : undefined;
  }
  const newest = replay.turns.at(-1);
  const separatorBytes = Buffer.byteLength(PART_SEPARATOR);
  const separatorTokens = estimateTextTokens(PART_SEPARATOR);
  const costs = replay.turns.map((turn) => ({
    bytes: Buffer.byteLength(turn.text),
    tokens: estimateTextTokens(turn.text),
  }));
  const withSuffix = (prefix: string, first: number) =>
    join(prefix, ...replay.turns.slice(first).map((turn) => turn.text));
  const suffixStart = (prefix: string) => {
    const base = newest ? join(prefix, newest.text) : "";
    if (!newest || !fits(base)) {
      return replay.turns.length;
    }
    let bytes = Buffer.byteLength(base);
    let tokens = estimateTextTokens(base);
    let first = replay.turns.length - 1;
    while (first > 0) {
      const cost = costs[first - 1];
      const nextBytes = bytes + separatorBytes + (cost?.bytes ?? 0);
      const nextTokens = tokens + separatorTokens + (cost?.tokens ?? 0);
      if (nextBytes > maxBytes || nextTokens > maxTokens) {
        const exact = withSuffix(prefix, first - 1);
        if (!fits(exact)) {
          break;
        }
        bytes = Buffer.byteLength(exact);
        tokens = estimateTextTokens(exact);
      } else {
        bytes = nextBytes;
        tokens = nextTokens;
      }
      first -= 1;
    }
    return first;
  };
  if (replay.summary && newest && fits(join(replay.summary, newest.text))) {
    const plain = suffixStart(replay.summary);
    if (plain < suffixStart(join(replay.summary, HISTORY_OMITTED))) {
      return {
        text: withSuffix(replay.summary, plain),
        priority: REPLAY_PRIORITY.newestAndSummary,
      };
    }
  }
  if (newest && fits(newest.text) && !fits(join(HISTORY_OMITTED, newest.text))) {
    return {
      text: withSuffix("", suffixStart("")),
      priority: replay.summary ? REPLAY_PRIORITY.newest : REPLAY_PRIORITY.newestAndSummary,
    };
  }
  if (!fits(HISTORY_OMITTED)) {
    return undefined;
  }
  const clipTurn = (
    turn: { message: AgentMessage } | undefined,
    before: string,
    after: string,
    maxSize = Number.POSITIVE_INFINITY,
    within = fits,
  ) => {
    const message = turn?.message;
    if (!message || !isClippable(message)) {
      return "";
    }
    const length = Math.min(Buffer.byteLength(messageText(message)), maxSize);
    const size = largestFitting(length, (n) =>
      within(join(before, clipMessage(message, n), after)),
    );
    return size > 0 && truncateUtf8Suffix(messageText(message), size).trim()
      ? clipMessage(message, size)
      : "";
  };
  const latest = replay.summaries.at(-1);
  const halfFits = (text: string) =>
    Buffer.byteLength(text) <= maxBytes / 2 && estimateTextTokens(text) <= maxTokens / 2;
  const newestWhole = newest !== undefined && fits(join(HISTORY_OMITTED, newest.text));
  const reserved = newestWhole
    ? newest.text
    : clipTurn(newest, HISTORY_OMITTED, "", MIN_EXCERPT_BYTES, halfFits);
  const summaryFits = (size: number) =>
    latest !== undefined && fits(join(clipSummary(latest, size), HISTORY_OMITTED, reserved));
  const summary = fits(join(replay.summary, HISTORY_OMITTED, reserved))
    ? replay.summary
    : latest && summaryFits(0)
      ? clipSummary(latest, largestFitting(Buffer.byteLength(latest.summary), summaryFits))
      : "";
  const head = join(summary, HISTORY_OMITTED);
  if (!newestWhole) {
    const excerpt = clipTurn(newest, head, "");
    const alone = excerpt ? "" : clipTurn(newest, "", "");
    if (alone) {
      return { text: alone, priority: REPLAY_PRIORITY.excerpt };
    }
    return {
      text: join(head, excerpt),
      priority: excerpt
        ? REPLAY_PRIORITY.excerpt
        : summary
          ? REPLAY_PRIORITY.summary
          : REPLAY_PRIORITY.notice,
    };
  }
  const first = suffixStart(head);
  const plain = suffixStart(summary);
  const priority =
    summary === replay.summary ? REPLAY_PRIORITY.newestAndSummary : REPLAY_PRIORITY.newest;
  if (plain < first) {
    return { text: withSuffix(summary, plain), priority };
  }
  const kept = withSuffix("", first);
  return {
    text: join(head, clipTurn(replay.turns[first - 1], head, kept), kept),
    priority,
  };
}

async function assembleHandoffContext(params: {
  instructions: string | undefined;
  previous: AgentMessage[];
  currentTurn: string;
  images: NonNullable<AgentHarnessAttemptParamsV2["images"]>;
  windowTokens: number;
  prepareContextMedia: AgentHarnessAttemptParamsV2["hostCapabilities"]["prepareContextMedia"];
}) {
  const { previous } = params;
  const promptParts = [
    params.instructions,
    previous.length ? `${CONTEXT_HEADER}${JSON.stringify(previous)}` : undefined,
    params.currentTurn,
  ].filter((part) => part !== undefined);
  const images = [...params.images];
  if (previous.length > 0 && params.prepareContextMedia) {
    const omitted = "[Earlier attachment contents omitted to fit the model context]";
    const historyIndex = promptParts.length - 1;
    let remaining = Math.max(
      0,
      params.windowTokens * 4 -
        Buffer.byteLength(promptParts.join(PART_SEPARATOR)) -
        images.length * IMAGE_BLOCK_TOKENS * 4 -
        omitted.length -
        2,
    );
    let mediaOmitted = false;
    for (const message of previous.toReversed()) {
      const media = await params.prepareContextMedia({
        message,
        maxChars: Math.max(1, remaining - "Earlier attachment context:\n".length - 2),
      });
      const mediaText = media.text ? `Earlier attachment context:\n${media.text}` : undefined;
      const size =
        (mediaText ? Buffer.byteLength(mediaText) + 2 : 0) +
        media.images.reduce(
          (sum, image) =>
            sum + Math.max(IMAGE_BLOCK_TOKENS * 4, Buffer.byteLength(JSON.stringify(image))),
          0,
        );
      if (size > remaining) {
        mediaOmitted = true;
        continue;
      }
      remaining -= size;
      promptParts.splice(historyIndex, 0, ...(mediaText ? [mediaText] : []));
      images.unshift(...media.images);
    }
    if (mediaOmitted) {
      promptParts.splice(historyIndex, 0, omitted);
    }
  }
  return { promptParts, images };
}

/** Same rule as the host's findAcpRequest, for entries this turn already read. */
function isAcpRequest(entry: SessionEntry, requestId?: string) {
  if (entry.type !== "message") {
    return false;
  }
  const key: unknown = Reflect.get(entry.message, "idempotencyKey");
  return requestId === undefined
    ? typeof key === "string" && key.includes(":acp:")
    : key === `${requestId}:acp:assistant` ||
        (entry.message.role === "user" &&
          (entry.id === requestId || requestId.startsWith(`${entry.id}:acp:`)));
}

function isSteeredInput(entry: SessionEntry) {
  if (entry.type !== "message" || entry.message.role !== "user") {
    return false;
  }
  const internal: unknown = Reflect.get(entry.message, "__openclaw");
  return (
    internal !== null &&
    typeof internal === "object" &&
    typeof Reflect.get(internal, "steerTargetRunId") === "string"
  );
}

function isSavedByRequest(entry: SessionEntry, requestId: string) {
  const key: unknown =
    entry.type === "message" ? Reflect.get(entry.message, "idempotencyKey") : undefined;
  return typeof key === "string" && key.startsWith(`${requestId}:acp:`);
}

function collectEntriesReceivedByRequest(
  entries: SessionEntry[],
  requestIndex: number,
  requestId: string,
) {
  const received = new Set<string>();
  const steers: string[] = [];
  for (const entry of entries.slice(requestIndex + 1)) {
    if (entry.type !== "message") {
      continue;
    }
    if (isSteeredInput(entry)) {
      steers.push(entry.id);
      continue;
    }
    if (entry.message.role === "user") {
      break;
    }
    if (!isSavedByRequest(entry, requestId)) {
      return received;
    }
    for (const id of [...steers.splice(0), entry.id]) {
      received.add(id);
    }
  }
  for (const id of steers) {
    received.add(id);
  }
  return received;
}

function buildReplayMessages(
  entries: SessionEntry[],
  previousIndex: number,
  currentId?: string,
  received: ReadonlySet<string> = new Set(),
) {
  const candidates = entries.slice(previousIndex + 1);
  const replay = candidates.filter((entry) => !received.has(entry.id) && entry.id !== currentId);
  const first = replay[0];
  const boundary = replay.findLast(
    (entry) => entry.type === "compaction" || entry.type === "reset",
  );
  const skippedKept =
    boundary?.firstKeptEntryId && received.has(boundary.firstKeptEntryId)
      ? candidates.findIndex((entry) => entry.id === boundary.firstKeptEntryId)
      : -1;
  if (boundary && skippedKept >= 0) {
    const successor = candidates
      .slice(skippedKept + 1)
      .find((entry) => !received.has(entry.id) && entry.id !== currentId);
    replay[replay.indexOf(boundary)] = {
      ...boundary,
      firstKeptEntryId: successor?.id ?? boundary.id,
    };
  } else if (
    first &&
    boundary?.firstKeptEntryId &&
    entries.some((entry, index) => index <= previousIndex && entry.id === boundary.firstKeptEntryId)
  ) {
    replay[replay.indexOf(boundary)] = { ...boundary, firstKeptEntryId: first.id };
  }
  return buildSessionContext(replay).messages;
}

export async function runAcpHarnessAttempt(params: {
  input: AgentHarnessAttemptParamsV2;
  runtime: CompleteAcpRuntime;
  agent: string;
  harnessId: string;
  bindings?: NativeSessionBindings;
  passRefreshLaunchId?: boolean;
  assertRefreshLaunchCurrent?: () => void;
  label: string;
  command: string[];
  generationSignal: AbortSignal;
  containment?: {
    stateDir: string;
    agentProcessEnvAllow?: readonly string[];
    agentProcessEnvBlock?: readonly string[];
  };
  logger?: { warn: (message: string) => void };
  promptTextLimitBytes?: number;
  allowThinkLevelClamp?: boolean;
}): Promise<EmbeddedRunAttemptResult> {
  const { input, runtime } = params;
  const { agentId, sessionKey } = input;
  if (!agentId || !sessionKey) {
    throw new Error("ACP chat requires an owned OpenClaw session");
  }
  const ownerAgentId: string = agentId;
  const bindingKey = harnessSessionKey(ownerAgentId, params.harnessId, input.sessionId);
  let bindingResource = bindingKey;
  let refresh: Awaited<ReturnType<NativeSessionBindings["read"]>>["pending"];
  let refreshHandle: AcpRuntimeTurnInput["handle"] | undefined;
  let publicationStarted = false;
  let publicationCommitted = false;
  const startedAtMs = Date.now();
  const exec = input.execOverrides;
  const fullAccess =
    input.permissionMode === "full" &&
    (exec?.mode ?? "full") === "full" &&
    (exec?.security ?? "full") === "full" &&
    (exec?.ask ?? "off") === "off";
  const turnContext = {
    runId: input.runId,
    config: input.config,
    agentId,
    sessionKey,
    sessionId: input.sessionId,
    workspaceDir: input.workspaceDir,
    modelProviderId: input.provider,
    modelId: input.modelId,
    trigger: input.trigger,
  };
  const hookContext = {
    ...turnContext,
    inputProvenance: input.inputProvenance,
    ...buildAgentHookContextChannelFields(input),
    channelContext: input.channelContext,
    contextTokenBudget: input.contextWindowInfo?.tokens ?? input.contextTokenBudget,
    contextWindowSource: input.contextWindowInfo?.source,
    contextWindowReferenceTokens: input.contextWindowInfo?.referenceTokens,
  };
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    params.generationSignal,
    ...(input.abortSignal ? [input.abortSignal] : []),
  ]);
  const assertActive = () => {
    signal.throwIfAborted();
    input.hostCapabilities.assertActive();
  };
  const promptStop = new AbortController();
  const onPartialReply = input.onPartialReply;
  let pendingPartialText: string | undefined;
  let partialDelivery: Promise<void> | undefined;
  let partialDeliveryFailure: { error: unknown } | undefined;
  const queuePartialReply = (text: string) => {
    if (!onPartialReply) {
      return;
    }
    if (partialDeliveryFailure) {
      throw partialDeliveryFailure.error;
    }
    pendingPartialText = text;
    partialDelivery ??= Promise.resolve().then(async () => {
      try {
        while (pendingPartialText !== undefined) {
          signal.throwIfAborted();
          const next = pendingPartialText;
          pendingPartialText = undefined;
          await onPartialReply({ text: next });
        }
      } catch (error) {
        pendingPartialText = undefined;
        partialDeliveryFailure = { error };
        promptStop.abort(error);
      } finally {
        partialDelivery = undefined;
      }
    });
  };
  const drainPartialReply = async () => {
    if (partialDelivery) {
      await racePromiseWithAbortSignal(partialDelivery, signal);
    }
    if (partialDeliveryFailure) {
      throw partialDeliveryFailure.error;
    }
  };
  const transcript = {
    agentId,
    sessionKey,
    sessionId: input.sessionId,
    storePath: resolveStorePath(input.config?.session?.store, { agentId }),
  };
  const history = createSessionTurnHistory({
    ...transcript,
    config: input.config,
    runId: input.runId,
    signal,
    source: createNativeSessionBindingScope(input.hostCapabilities.assertActive)
      .assertLegacyCurrent,
  });
  const recorder = input.userTurnTranscriptRecorder;
  if (!recorder && !input.suppressNextUserMessagePersistence) {
    throw new Error("ACP chat requires its admitted transcript recorder");
  }
  let replaySafe = true;
  let staleRetried = false;
  let text = "";
  let preToolFallbackText = "";
  let savedText = "";
  let savedFallbackText = "";
  let textIndex = 1;
  let savedPiece: { itemId: string; commentaryId: string; text: string } | undefined;
  let saveText = async () => {};
  let publishedLength = 0;
  let segmentText = "";
  let segmentMessageId: string | undefined;
  let segmentMayBeSilent = true;
  let preserveSegmentSpacing = false;
  let sawSilentSegment = false;
  let toolStarts = 0;
  let lastSilentAt = -1;
  let lastVisibleAt = -1;
  let segmentFirstAt = -1;
  let segmentLastAt = -1;
  let fallbackBoundary = false;
  let toolBoundaryPending = false;
  let preToolEmitted = false;
  let pendingNewAssistantStream = false;
  let hasPublishedAssistantText = false;
  let assistantMessageIndex = 0;
  let commentaryIndex = 0;
  let requestTextStart = 0;
  let antigravity = false;
  const joinedText = () => {
    if (!text) {
      return plainSilentLine(segmentText);
    }
    const leadingBreak = /^\r?\n\r?\n/u.exec(segmentText)?.[0] ?? "";
    const reply = plainSilentLine(segmentText.slice(leadingBreak.length));
    const control = `${SILENT_REPLY_TOKEN}\n`;
    const separator = preserveSegmentSpacing ? leadingBreak : "\n\n";
    return `${text}${separator}${reply.slice(0, control.length).toUpperCase() === control ? reply.slice(control.length) : reply}`;
  };
  const readGenerationFailure = (joined: string, streaming = false) => {
    if (!segmentText.trimStart().startsWith("⚠")) {
      return undefined;
    }
    return findAgyGenerationFailure(joined, streaming);
  };
  const visibleText = () => {
    if (!antigravity) {
      return joinedText();
    }
    const joined = stripAgyCompletionMarker(joinedText(), true).trimEnd();
    const noticeStart =
      readGenerationFailure(joined, true)?.start ?? AGY_NOTICE.exec(joined)?.index;
    if (noticeStart === undefined) {
      return joined;
    }
    const visible = joined.slice(0, noticeStart).trimEnd();
    return isSilentReplyText(visible) ? "" : visible;
  };
  const unsavedText = (reply: string) => {
    if (!savedText) {
      return reply;
    }
    return reply.startsWith(savedText)
      ? reply.slice(savedText.length).trimStart()
      : savedText.startsWith(reply)
        ? ""
        : reply;
  };
  const finishSegment = () => {
    if (isSilentReplyText(plainSilentLine(segmentText))) {
      sawSilentSegment = true;
      lastSilentAt = segmentFirstAt;
    } else if (segmentText.trim()) {
      text = joinedText();
      lastVisibleAt = segmentLastAt;
    } else if (preserveSegmentSpacing) {
      text += segmentText;
    }
    segmentFirstAt = -1;
    segmentText = "";
    segmentMessageId = undefined;
    segmentMayBeSilent = true;
    preserveSegmentSpacing = false;
  };
  let assistantStarted = false;
  let reasoning = "";
  let started = false;
  let backendFailed = false;
  let settled = false;
  let lastActivityAtMs = 0;
  let userWaits = 0;
  const tools = createAcpToolTracker();
  const awaitUser = async <T>(wait: () => Promise<T>): Promise<T> => {
    userWaits += 1;
    try {
      return await wait();
    } finally {
      userWaits -= 1;
      lastActivityAtMs = Date.now();
    }
  };
  let timedOut = false;
  let denied = false;
  let approvalFailure: Error | undefined;
  let failure: unknown;
  let cancelled = false;
  let terminalAnchor: EmbeddedRunAttemptResult["contextEngineTerminalAnchor"];
  // The switch view this attempt seeds, which its reply records for the run's later seeds.
  let handoffRecord: ContextHandoffRecord | undefined;
  let assistant: Extract<AgentMessage, { role: "assistant" }> | undefined;
  let assistantIdempotencyKey: string | undefined;
  let contextTokens: number | undefined;
  let contextUsed: number | undefined;
  let attemptUsage: EmbeddedRunAttemptResult["attemptUsage"];
  const toolUpdates = new Map<string | symbol, EmbeddedRunAttemptResult["toolMetas"][number]>();
  let messages: AgentMessage[] = [];
  let loopback: ToolLoopback | undefined;
  const closeLoopback = () => {
    const owned = loopback;
    loopback = undefined;
    return owned?.close();
  };
  let releasePreflight: (() => Promise<void>) | undefined;
  async function abandonPreflight() {
    const release = releasePreflight;
    releasePreflight = undefined;
    await release?.().catch(() =>
      log.warn("Could not release unused ACP worker", { runId: input.runId }),
    );
  }
  let toolFacts: Awaited<ReturnType<ToolLoopback["close"]>> | undefined;
  let compacting = false;
  let steerTurn: { handle: AcpRuntimeTurnInput["handle"]; requestId: string } | undefined;
  let steerGate: "pending" | "ready" | "closed" = "pending";
  let resolveSteerGate = () => {};
  const steerGateDecided = new Promise<void>((resolve) => {
    resolveSteerGate = resolve;
  });
  const closeSteerGate = () => decideSteerGate("closed");
  const decideSteerGate = (next: "ready" | "closed") => {
    if (steerGate === "closed" || steerGate === next) {
      return;
    }
    steerGate = next;
    signal.removeEventListener("abort", closeSteerGate);
    resolveSteerGate();
  };
  const waitForSteerGate = async (
    options: Parameters<ActiveRunInjection["queueMessage"]>[1],
    deadline: AbortSignal | undefined,
  ) => {
    if (steerGate !== "pending") {
      return;
    }
    const stop = AbortSignal.any([
      ...(options?.abortSignal ? [options.abortSignal] : []),
      ...(deadline ? [deadline] : []),
    ]);
    await racePromiseWithAbortSignal(steerGateDecided, stop, (aborted) => aborted.reason);
  };
  const canSteer = () =>
    steerGate === "ready" && started && !settled && !signal.aborted && steerTurn !== undefined;
  const promptAttachments = (images: AgentHarnessAttemptParamsV2["images"]) =>
    images?.length
      ? { attachments: images.map(({ data, mimeType }) => ({ data, mediaType: mimeType })) }
      : {};
  const steer = async (
    steerText: string,
    options: Parameters<ActiveRunInjection["queueMessage"]>[1],
    assertCurrent: () => void,
    prepareCurrent?: () => Promise<void>,
  ) => {
    let result: { transcriptCommit: "unconfirmed"; errorMessage: string } | undefined;
    const deadline =
      options?.deliveryTimeoutMs !== undefined
        ? AbortSignal.timeout(Math.max(1, options.deliveryTimeoutMs))
        : undefined;
    try {
      await waitForSteerGate(options, deadline);
      let images: AgentHarnessAttemptParamsV2["images"];
      if (options && hasPromptImageInput(options)) {
        if (options.media?.some((fact) => fact.unresolvedThisTurn)) {
          throw new Error("An inbound image could not be resolved for ACP steering");
        }
        const { abortSignal, withdrawalSignal, imageOrder = [] } = options;
        const stop = AbortSignal.any(
          [signal, abortSignal, withdrawalSignal, deadline].filter((s) => s !== undefined),
        );
        assertActive();
        assertCurrent();
        stop.throwIfAborted();
        if (!canSteer()) {
          throw new Error(`${params.label} is not accepting input for this turn`);
        }
        const loading = detectAndLoadAgentHarnessPromptImages({
          prompt: "",
          workspaceDir: input.workspaceDir,
          model: input.model,
          config: input.config,
          agentId,
          workspaceOnly: resolveAttemptFsWorkspaceOnly({
            config: input.config,
            sessionAgentId: agentId,
            requireWorkspaceOnly: input.requireWorkspaceOnly,
          }),
          sandbox:
            input.sandbox?.enabled && input.sandbox.fsBridge
              ? { root: input.sandbox.workspaceDir, bridge: input.sandbox.fsBridge }
              : undefined,
          existingImages: options.images,
          imageOrder: options.imageOrder,
          media: options.media,
          userTurnTranscriptRecorder: options.userTurnTranscriptRecorder,
        });
        const loaded = await racePromiseWithAbortSignal(loading, stop, (s) => s.reason);
        assertCurrent();
        const facts = options.media?.filter((fact) => hasPromptImageInput({ media: [fact] })) ?? [];
        const offloaded = imageOrder.filter((kind) => kind === "offloaded").length;
        const indexed = loaded.imageFactIndexes.filter((index) => index !== null).length;
        // Every inline image survived, every "offloaded" entry was loaded from its file,
        // and every image fact came back as an image.
        if (
          loaded.failedMediaCount ||
          !loaded.images.length ||
          loaded.images.length !== (options.images?.length ?? 0) + loaded.loadedCount ||
          loaded.loadedCount < offloaded ||
          indexed < facts.length
        ) {
          throw new Error("Could not load all images for ACP steering");
        }
        images = loaded.images;
      }
      const inbound:
        | (NonNullable<typeof options>["currentInboundContext"] & {
            refreshQueuedMessage?: (prompt: string) => Promise<{ prompt: string } | undefined>;
          })
        | undefined = options?.currentInboundContext;
      const edit =
        canSteer() && inbound?.refreshQueuedMessage
          ? await inbound.refreshQueuedMessage(steerText)
          : undefined;
      await prepareCurrent?.();
      deadline?.throwIfAborted();
      if (!steerTurn || !canSteer()) {
        throw new Error(`${params.label} is not accepting input for this turn`);
      }
      let submitting = false;
      const submission = runtime.steerTurn({
        handle: steerTurn.handle,
        requestId: steerTurn.requestId,
        ...promptAttachments(images),
        text: buildCurrentInboundPrompt({
          context: inbound?.consumeForSubmission?.() ?? inbound,
          prompt: edit?.prompt ?? steerText,
        }),
        signal,
        assertActive: () => {
          assertActive();
          assertCurrent();
          deadline?.throwIfAborted();
          if (!canSteer()) {
            throw new Error(`${params.label} is not accepting input for this turn`);
          }
          submitting = true;
        },
      });
      if (deadline) {
        const submitted = await racePromiseWithAbortSignal(submission, deadline).then(
          () => true,
          (error: unknown) => {
            if (!deadline.aborted) {
              throw error;
            }
            return false;
          },
        );
        if (!submitted) {
          submission.catch(() => {});
          if (!submitting) {
            throw new Error(
              `${params.label} did not start steered input before its delivery deadline`,
            );
          }
          return {
            transcriptCommit: "unconfirmed" as const,
            errorMessage: `${params.label} did not confirm steered input before its delivery deadline`,
          };
        }
      } else {
        await submission;
      }
      lastActivityAtMs = Date.now();
      options?.onQueueAccepted?.(true);
      const steered = options?.userTurnTranscriptRecorder;
      if (steered) {
        steered.markSentToProvider?.();
        try {
          void saveText().catch(() => {});
          await history.user(() => steered.persistApproved());
          if (!steered.hasPersisted()) {
            throw new Error("ACP steered input was not committed to its transcript");
          }
        } catch (error) {
          result = { transcriptCommit: "unconfirmed", errorMessage: formatErrorMessage(error) };
        }
      }
    } finally {
      options?.onQueueSettled?.();
    }
    return result;
  };
  const messageInjectionV2 = {
    version: 2 as const,
    supportsDeferredContext: true as const,
    isAvailable: () => (steerGate === "pending" ? !settled && !signal.aborted : canSteer()),
    queueMessage: (steerText, options, assertCurrent) => steer(steerText, options, assertCurrent),
    queueMessageAsync: (steerText, options, preparation) =>
      steer(steerText, options, preparation.assertCurrent, preparation.prepareCurrent),
  } satisfies ActiveRunInjection;
  const activeRun = {
    kind: "embedded" as const,
    runId: input.runId,
    toolAuthorityFingerprint: input.toolAuthorityFingerprint,
    queueMessage: async () => {
      throw new Error(`${params.label} does not support live message injection`);
    },
    messageInjectionV2,
    supportsTranscriptCommitWait: true,
    supportsQueueMessageImages: input.model.input.includes("image"),
    isStreaming: () => started && !settled,
    isAborted: () => signal.aborted,
    ownsLiveness: () =>
      !settled &&
      !signal.aborted &&
      (compacting ||
        (started &&
          (userWaits > 0 ||
            tools.commandRunning() ||
            Date.now() - lastActivityAtMs <
              (tools.running() ? ACP_QUIET_TOOL_MS : ACP_ACTIVITY_GRACE_MS)))),
    isCompacting: () => compacting,
    cancel: () => controller.abort(),
    abort: () => controller.abort(),
    sourceReplyDeliveryMode: input.sourceReplyDeliveryMode,
    taskSuggestionDeliveryMode: input.taskSuggestionDeliveryMode,
  };
  let activeRegistered = false;
  let activeAttachment: ReturnType<typeof setActiveEmbeddedRun> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function retryStaleHandle<A, T>(
    operation: (arg: A) => Promise<T>,
    arg: A,
    refreshStaleHandle: () => Promise<unknown> | undefined,
  ): Promise<T> {
    try {
      return await operation(arg);
    } catch (error) {
      if (
        staleRetried ||
        !replaySafe ||
        !(error instanceof AcpRuntimeError) ||
        error.detailCode !== ACPX_STALE_HANDLE
      ) {
        throw error;
      }
      assertActive();
      staleRetried = true;
      await abandonPreflight();
      await refreshStaleHandle();
      assertActive();
      return await operation(arg);
    }
  }
  function sessionChanged() {
    replaySafe = false;
    const message = `Your message was not sent: ${params.label}’s conversation history or available tools no longer match. Send your message again.`;
    return Object.assign(new AgentHarnessPreflightError(message, { userMessage: message }), {
      detailCode: AcpRuntimeError.sessionChangedBeforeSend,
    });
  }
  async function prepareSession(
    contained: Awaited<ReturnType<typeof prepareAgyContainedLaunch>> | undefined,
    systemPromptAppend: string | undefined,
    expected?: { mcpServers: McpServers | undefined; lastRequestId: string | undefined },
  ) {
    let mcpServers = expected?.mcpServers;
    async function attachTools() {
      loopback = await input.hostCapabilities.openToolLoopback?.({
        ...(contained ? { hostOwnedTools: CONTAINED_HOST_OWNED_TOOLS } : {}),
        excludedTools: ["sessions_yield"],
        ...(refresh && { toolCallsAllowed: () => publicationCommitted }),
      });
      assertActive();
      mcpServers = loopback
        ? [
            {
              type: "http" as const,
              name: "openclaw",
              url: loopback.url,
              headers: Object.entries(loopback.headers).map(([name, value]) => ({ name, value })),
            },
          ]
        : [];
    }
    const toolsAtCreation = params.agent === "vibe" && !expected;
    if (toolsAtCreation) {
      await attachTools();
    }
    const refreshLaunchId =
      params.passRefreshLaunchId && !publicationStarted ? refresh?.candidateRevision : undefined;
    if (refreshLaunchId) {
      params.assertRefreshLaunchCurrent?.();
    }
    const target = () => ({
      onPreflightRelease(release: () => Promise<void>) {
        releasePreflight = release;
      },
      agentId,
      sessionKey: contained ? `${bindingResource}:contained` : bindingResource,
      agent: params.agent,
      agentCommand: contained?.command ?? params.command,
      ...(refreshLaunchId ? { refreshLaunchId } : {}),
      mode: "persistent" as const,
      bridgeSession: {
        agentId,
        sessionKey,
        native: true,
        ...(contained ? { contained: true } : {}),
        ...(mcpServers && { mcpServers }),
      },
      cwd: contained?.cwd ?? input.cwd ?? input.workspaceDir,
      ...(systemPromptAppend && {
        sessionOptions: { systemPrompt: { append: systemPromptAppend } },
      }),
    });
    let handle = await runtime.ensureSession(target());
    if (refresh && !publicationStarted) {
      refreshHandle = handle;
    }
    assertActive();
    const supportsToolAttachment =
      (params.agent === "antigravity" && isNativeAgyLaunch(params.command)) ||
      (await runtime.advertisesHttpMcp({ handle }));
    if (expected && supportsToolAttachment !== (mcpServers !== undefined)) {
      throw sessionChanged();
    }
    if (toolsAtCreation && !supportsToolAttachment) {
      await closeLoopback();
      mcpServers = undefined;
      assertActive();
    }
    const status = await runtime.getStatus({ handle });
    assertActive();
    const lastRequestId = lastRecordedRequestId(status.lastRequestId);
    if (expected && lastRequestId !== expected.lastRequestId) {
      throw sessionChanged();
    }
    if (contained) {
      await assertAgyDefaultMode({ runtime, handle, status, signal, assertActive });
    }
    const nativeModelId =
      params.agent === "vibe" && input.provider === "mistral"
        ? resolveVibeMistralModelId(
            input.modelId,
            status.models?.availableModels?.map(({ modelId }) => modelId) ?? [],
          )
        : input.modelId;
    if (!nativeModelId) {
      throw new Error(
        `${params.label} does not advertise mistral/${input.modelId}. Refresh models and choose an advertised model.`,
      );
    }
    const modelChanged = status.models?.currentModelId !== nativeModelId;
    if (modelChanged) {
      await runtime.setModel({ handle, model: nativeModelId, signal, assertActive });
    }
    assertActive();
    const compat = asOptionalRecord(input.model.compat);
    const catalogDefault = compat?.defaultThinkingLevel;
    const inheritedEffort =
      typeof catalogDefault === "string" &&
      Array.isArray(compat?.thinkingLevels) &&
      compat.thinkingLevels.includes(catalogDefault)
        ? catalogDefault
        : undefined;
    const requestedEffort = input.requestedThinkLevel ?? inheritedEffort;
    if (requestedEffort !== undefined) {
      const selected = modelChanged ? await runtime.getStatus({ handle, signal }) : status;
      assertActive();
      const option = readAcpSelectOption(selected.details?.configOptions, "thought_level");
      const levels = selected.models?.currentModelId === nativeModelId ? option?.values : undefined;
      const canClamp =
        (params.allowThinkLevelClamp ?? isAgentHarnessThinkLevelClampAllowed()) ||
        input.requestedThinkLevel === undefined;
      let effort: string | undefined = requestedEffort;
      if ((option || inheritedEffort !== undefined) && !levels?.includes(requestedEffort)) {
        if (canClamp) {
          effort = resolveAcpSupportedThinkingLevel({
            requested: requestedEffort,
            offeredLevels: levels,
            currentValue: option?.currentValue,
          });
        } else {
          const hint = levels?.length
            ? `Choose one of: ${levels.join(", ")}.`
            : "Choose a supported effort.";
          throw new Error(
            `${params.label} does not offer thinking level ${requestedEffort} for this model. ${hint} Then retry your message.`,
          );
        }
      }
      if (effort !== undefined && option && option.currentValue !== effort) {
        const accepted = await runtime.setConfigOption({
          handle,
          key: option.id,
          value: effort,
          signal,
          assertActive,
        });
        assertActive();
        const applied = readAcpSelectOption(accepted?.configOptions, "thought_level");
        if (applied?.id !== option.id || applied.currentValue !== effort) {
          throw new Error(
            `${params.label} did not apply thinking level ${effort}. Choose another supported effort and retry your message.`,
          );
        }
      }
    }
    if (supportsToolAttachment && !expected && (!toolsAtCreation || lastRequestId)) {
      if (!toolsAtCreation) {
        await attachTools();
      }
      await runtime.close({
        handle,
        reason: "native-tools-reattach",
        discardPersistentState: false,
      });
      await abandonPreflight();
      assertActive();
      handle = await runtime.ensureSession(target());
      if (refresh && !publicationStarted) {
        refreshHandle = handle;
      }
      assertActive();
    }
    const advertisesAntigravity = await runtime.advertisesAntigravity({ handle });
    assertActive();
    return { handle, status, lastRequestId, mcpServers, advertisesAntigravity };
  }
  async function retirePreviousBinding(revision: string) {
    const resource = nativeBindingResource(bindingKey, revision);
    for (const variant of params.containment ? ["", ":contained"] : [""]) {
      try {
        const handle = await runtime.findSession({
          sessionKey: `${resource}${variant}`,
          agentId: ownerAgentId,
          agent: params.agent,
        });
        if (handle) {
          const predecessor = {
            ...handle,
            bridgeSession: {
              agentId: ownerAgentId,
              sessionKey,
              native: true,
              ...(variant ? { contained: true } : {}),
            },
          };
          await runtime.close({
            handle: predecessor,
            reason: "native-session-refreshed",
            discardPersistentState: false,
          });
        }
      } catch {
        log.warn("Could not release the previous ACP session", { runId: input.runId });
      }
    }
  }
  try {
    assertActive();
    signal.addEventListener("abort", closeSteerGate, { once: true });
    const binding = await params.bindings?.read(bindingKey);
    assertActive();
    refresh = binding?.pending;
    if (binding) {
      bindingResource = nativeBindingResource(
        bindingKey,
        refresh?.candidateRevision ?? binding.revision,
      );
    }
    activeAttachment = setActiveEmbeddedRun(
      input.sessionId,
      activeRun,
      sessionKey,
      input.sessionFile,
      agentId,
    );
    activeRegistered = true;
    timer = setTimeout(() => {
      timedOut = true;
      input.onAttemptTimeout?.(new Error("ACP turn timed out"));
      controller.abort();
    }, input.timeoutMs);
    timer.unref();
    const { findAcpRequest } = input.hostCapabilities;
    const readHistory = (forkRead?: "history") =>
      SessionManager.openModelContextAsync(transcript, {
        cwd: input.workspaceDir,
        signal,
        forkRead,
      });
    const sessionContext = await readHistory(findAcpRequest && "history");
    let entries = sessionContext.getBranch();
    let partial = entries.some((entry) => entry.type === "compaction" || entry.type === "reset");
    const findRequest = async (requestId?: string) => {
      const find = () => entries.findLast((entry) => isAcpRequest(entry, requestId));
      const kept = find();
      if (kept || !partial) {
        return kept;
      }
      try {
        // SAFETY: the host returns the stored transcript entry unchanged.
        return (await findAcpRequest?.(requestId, signal)) as SessionEntry | undefined;
      } catch (error) {
        signal.throwIfAborted();
        log.warn(`ACP lookup failed (${toErrorObject(error, "").name}); reading full history`);
        entries = (await readHistory()).getBranch();
        partial = false;
        return find();
      }
    };
    messages = sessionContext.buildSessionContext().messages;
    assertActive();
    const contained =
      params.containment &&
      (input.pluginHarnessToolPolicyRestricted === true ||
        Boolean(input.pluginHarnessToolPolicySafeDeniedTools?.length))
        ? await prepareAgyContainedLaunch({ ...params.containment, command: params.command })
        : undefined;
    assertActive();
    const resolveBootstrap = () =>
      resolveBootstrapContextForRun({
        workspaceDir: input.workspaceDir,
        config: input.config,
        sessionKey,
        sessionId: input.sessionId,
        agentId,
        chatType: input.chatType,
        contextMode: input.bootstrapContextMode,
        runKind: input.bootstrapContextRunKind,
      });
    const sessionBootstrap =
      params.agent === "antigravity" && !(await findRequest())
        ? await resolveBootstrap()
        : undefined;
    assertActive();
    let systemPromptAppend =
      sessionBootstrap?.contextFiles.map((file) => `${file.path}\n${file.content}`).join("\n\n") ||
      undefined;
    let prepared = await retryStaleHandle(
      (launch: typeof contained) => prepareSession(launch, systemPromptAppend),
      contained,
      closeLoopback,
    );
    antigravity = prepared.advertisesAntigravity;
    const steerable = (await runtime.getCapabilities({ handle: prepared.handle })).steer === true;
    if (!steerable) {
      decideSteerGate("closed");
    }
    assertActive();
    const { lastRequestId } = prepared;
    const resumed = !lastRequestId && prepared.status.sessionOrigin === "resume";
    const previousEntry = lastRequestId ? await findRequest(lastRequestId) : undefined;
    if (lastRequestId && !previousEntry) {
      throw new Error(
        "ACP conversation history cannot be reconciled; reset this session before continuing",
      );
    }
    const interrupted = previousEntry?.type === "message" && previousEntry.message.role === "user";
    if (
      lastRequestId &&
      interrupted &&
      !entries.includes(previousEntry) &&
      entries.some((entry) => isSteeredInput(entry) || isSavedByRequest(entry, lastRequestId))
    ) {
      entries = (await readHistory()).getBranch();
    }
    await recorder?.persistApproved({ expectedSessionId: input.sessionId });
    assertActive();
    const admission = recorder?.getAdmissionReceipt();
    if (recorder && (recorder.isBlocked() || !recorder.hasPersisted() || !admission)) {
      throw new Error("ACP input was not admitted to its transcript");
    }
    const findLastInput = () =>
      entries.findLast((entry) => entry.type === "message" && entry.message.role === "user")?.id;
    if (partial && !admission && !findLastInput()) {
      entries = (await readHistory()).getBranch();
    }
    const previousIndex = entries.findIndex((entry) => entry.id === previousEntry?.id);
    const requestAnchor = admission?.entryId ?? findLastInput() ?? input.runId;
    const bootstrapAppended =
      systemPromptAppend !== undefined &&
      !lastRequestId &&
      !resumed &&
      (await runtime.advertisesSystemPromptAppend({ handle: prepared.handle }));
    assertActive();
    const bootstrap =
      !lastRequestId && !resumed && !bootstrapAppended
        ? (sessionBootstrap ?? (await resolveBootstrap()))
        : undefined;
    const toolNames = loopback?.toolNames ?? [];
    const targetToolNames = loopback?.targetToolNames ?? toolNames;
    const promptBudget = input.contextTokenBudget ?? input.model.contextWindow;
    const developerInstructions = [
      ...(bootstrap?.contextFiles.map((file) => `${file.path}\n${file.content}`) ?? []),
      toolNames.length
        ? buildHarnessVisibleReplyGuidance({
            sourceReplyDeliveryMode: input.sourceReplyDeliveryMode,
            messageToolAvailable: targetToolNames.includes("message"),
            currentConversation: {
              agentSessionKey: sessionKey,
              currentChannelProvider: input.messageChannel ?? input.messageProvider,
              currentChannelId: input.currentChannelId,
              currentMessagingTarget: input.currentMessagingTarget,
            },
            requireExplicitMessageTarget:
              input.requireExplicitMessageTarget ?? isSubagentSessionKey(sessionKey),
            messageToolFinalByDefault: input.messageToolFinalByDefault,
          })
        : undefined,
      contained ? buildAgyContainedToolGuidance(toolNames.length > 0) : undefined,
      params.agent === "antigravity" &&
      toolNames.includes("dispatch_action") &&
      targetToolNames.some((name) => !toolNames.includes(name))
        ? "On the `openclaw` MCP server, call tools listed by the server directly. Discovering or describing a catalog-only tool does not make it directly callable. For a catalog-only tool, call `dispatch_action` with its exact `id` and `args` matching its input schema."
        : undefined,
      // Other runtimes get this from the core tool-call style section; ACP agents bring
      // native tools unless contained, so ask for the same pre-tool commentary.
      contained && !toolNames.length ? undefined : ACP_TOOL_NARRATION,
      input.extraSystemPrompt,
    ]
      .filter(Boolean)
      .join("\n\n");
    const built = await resolveAgentHarnessBeforePromptBuildResult({
      currentUserMessage: recorder ? ((await recorder.resolveMessage()) ?? input.prompt) : "",
      prompt: input.prompt,
      currentInboundContext: input.currentInboundContext,
      messages,
      // Keep profile guidance in this turn's budgeted envelope. A prompt hook can
      // replace it without changing a resumed agent's workspace bootstrap.
      developerInstructions:
        input.runtimePlan?.prompt.formatModelProfileInstructions?.(developerInstructions) ??
        developerInstructions,
      ctx: { ...turnContext, contextTokenBudget: promptBudget },
      bootstrapContextRunKind: input.bootstrapContextRunKind,
      execContext: contained
        ? {
            execOverrides: input.execOverrides,
            bashElevated: input.bashElevated,
            toolNames: () => targetToolNames,
          }
        : undefined,
    });
    if (bootstrapAppended && built.systemPromptReplaced) {
      await runtime.close({
        handle: prepared.handle,
        reason: "prompt-hook-replaced-instructions",
        discardPersistentState: true,
      });
      await abandonPreflight();
      assertActive();
      systemPromptAppend = undefined;
      prepared = await prepareSession(contained, undefined, prepared);
      antigravity = prepared.advertisesAntigravity;
      assertActive();
    }
    const promptToolsAllowed = built.toolsAllow
      ? toolPolicy.createToolPolicyMatcher({ allow: built.toolsAllow })
      : undefined;
    if (promptToolsAllowed && (!contained || !targetToolNames.every(promptToolsAllowed))) {
      throw new Error("ACP cannot enforce this prompt-hook tool restriction");
    }
    const instructions = built.developerInstructions
      ? `Conversation instructions:\n${built.developerInstructions}`
      : undefined;
    const currentTurn = `Current turn:\n${built.prompt}`;
    const inputImages = input.images ?? [];
    const windowTokens =
      (input.contextTokenBudget ?? input.model.contextWindow ?? DEFAULT_CONTEXT_TOKENS) -
      (bootstrapAppended && systemPromptAppend ? estimateTextTokens(systemPromptAppend) : 0);
    const separatorBytes = Buffer.byteLength(PART_SEPARATOR);
    const measured =
      previousEntry?.type === "message" && previousEntry.message.role === "assistant"
        ? previousEntry.message.usage?.contextUsage
        : undefined;
    const sameNativeContext =
      Boolean(lastRequestId) && !compactedSinceLastRequest(prepared.status.lastRequestId);
    const occupiedTokens = measured?.state === "available" ? measured.promptTokens : 0;
    const promptTokenRoom = windowTokens - occupiedTokens - inputImages.length * IMAGE_BLOCK_TOKENS;
    const promptByteRoom = Math.min(
      promptTokenRoom * 4,
      params.promptTextLimitBytes ?? Number.POSITIVE_INFINITY,
    );
    const handoffRoute =
      input.continuation !== undefined ||
      input.pluginRuntimeRefreshMessages !== undefined ||
      input.skipPreparedUserTurnMessage === true ||
      input.replayCurrentTranscript !== undefined;
    const excludeCurrent = (message: AgentMessage) =>
      !admission?.idempotencyKey ||
      Reflect.get(message, "idempotencyKey") !== admission.idempotencyKey;
    const fixedText = [instructions, currentTurn].filter(Boolean).join(PART_SEPARATOR);
    const roomBytes =
      promptByteRoom -
      Buffer.byteLength(fixedText) -
      separatorBytes -
      Buffer.byteLength(CONTEXT_HEADER);
    // A switch or fallback into a fresh session of this agent seeds a bounded view, sized as the
    // text it sends within the room left after fixed input. A resumed session keeps its own
    // context and the missed-history budget.
    const switched =
      lastRequestId ||
      resumed ||
      handoffRoute ||
      (input.contextEngine && input.contextEngine.info.id !== "legacy")
        ? undefined
        : selectNativeSwitchHistory({
            messages: buildReplayMessages(entries, previousIndex, admission?.entryId).filter(
              excludeCurrent,
            ),
            route: `${input.provider}/${input.modelId}`,
            sessionKey,
            historyTool: targetToolNames.includes("sessions_history"),
            searchTool: targetToolNames.includes("sessions_search"),
            contextTokens: windowTokens,
            config: input.config,
            maxBytes: Math.max(0, roomBytes),
            messageBytes: (message) =>
              Buffer.byteLength(serializeMessages([message])) + separatorBytes,
          });
    handoffRecord = switched?.record;
    // The switch cap also bounds the attachment text restored for that history.
    const textAllowanceBytes = Math.min(roomBytes, switched?.maxBytes ?? Number.POSITIVE_INFINITY);
    const textAllowanceTokens =
      promptTokenRoom - estimateTextTokens(`${CONTEXT_HEADER}${PART_SEPARATOR}${fixedText}`);
    const previous =
      switched?.messages ??
      (resumed
        ? []
        : !lastRequestId && input.hostCapabilities.prepareBoundedSeed
          ? !handoffRoute && (textAllowanceBytes <= 0 || textAllowanceTokens <= 0)
            ? []
            : await input.hostCapabilities.prepareBoundedSeed({
                assertCurrent: assertActive,
                signal,
              })
          : buildReplayMessages(
              entries,
              previousIndex,
              admission?.entryId,
              lastRequestId && interrupted
                ? collectEntriesReceivedByRequest(entries, previousIndex, lastRequestId)
                : undefined,
            )
      ).filter(excludeCurrent);
    const handoffContext = handoffRoute
      ? await assembleHandoffContext({
          instructions,
          previous,
          currentTurn,
          images: inputImages,
          windowTokens,
          prepareContextMedia: input.hostCapabilities.prepareContextMedia,
        })
      : undefined;
    const mediaOmittedNotice = "[Earlier attachment contents omitted to fit the model context]";
    const noticeBytes = input.hostCapabilities.prepareContextMedia
      ? Buffer.byteLength(mediaOmittedNotice) + separatorBytes
      : 0;
    const noticeTokens = input.hostCapabilities.prepareContextMedia
      ? estimateTextTokens(`${PART_SEPARATOR}${mediaOmittedNotice}`)
      : 0;
    const historyBytes = Math.max(0, textAllowanceBytes - noticeBytes);
    const replayTokens = Math.max(0, textAllowanceTokens - noticeTokens);
    const serializedReplay =
      !handoffContext && previous.length ? serializeReplay(previous) : undefined;
    const reserveReplay = serializedReplay
      ? boundReplayContext(serializedReplay, historyBytes, replayTokens)
      : undefined;
    const reservePriority = reserveReplay?.priority ?? REPLAY_PRIORITY.notice;
    const fullReplay =
      serializedReplay && noticeBytes > 0 && reservePriority < REPLAY_PRIORITY.newestAndSummary
        ? boundReplayContext(
            serializedReplay,
            Math.max(0, textAllowanceBytes),
            Math.max(0, textAllowanceTokens),
          )
        : undefined;
    const selected =
      fullReplay !== undefined && fullReplay.priority > reservePriority
        ? fullReplay
        : reserveReplay;
    let replay = selected?.text;
    let replayPriority = selected?.priority ?? REPLAY_PRIORITY.notice;
    const promptParts = handoffContext?.promptParts ?? [
      ...(instructions ? [instructions] : []),
      ...(replay === undefined ? [] : [`${CONTEXT_HEADER}${replay}`]),
      currentTurn,
    ];
    const images = handoffContext?.images ?? [...inputImages];
    if (
      !handoffContext &&
      previous.length > 0 &&
      input.hostCapabilities.prepareContextMedia &&
      textAllowanceBytes > 0 &&
      textAllowanceTokens > 0
    ) {
      const mediaHeader = "Earlier attachment context:\n";
      const historyIndex = promptParts.length - 1;
      const windowBytes =
        (windowTokens - occupiedTokens) * 4 -
        Buffer.byteLength(promptParts.join(PART_SEPARATOR)) -
        images.length * IMAGE_BLOCK_TOKENS * 4;
      let remainingBytes = Math.max(0, windowBytes - noticeBytes);
      const reservedWindowBytes = Math.max(0, windowBytes) - remainingBytes;
      const reservedTextBytes = Math.max(0, textAllowanceBytes) - historyBytes;
      const reservedTokens = Math.max(0, textAllowanceTokens) - replayTokens;
      let textBytes = historyBytes - (replay ? Buffer.byteLength(replay) : 0);
      let remainingTokens = replayTokens - (replay === undefined ? 0 : estimateTextTokens(replay));
      let mediaOmitted = false;
      let screenshotTried = false;
      for (const message of previous.toReversed()) {
        const media = await input.hostCapabilities.prepareContextMedia({
          message,
          maxChars: Math.max(
            1,
            Math.min(
              remainingBytes + reservedWindowBytes,
              textBytes + reservedTextBytes,
              (remainingTokens + reservedTokens) * 4,
            ) -
              mediaHeader.length -
              separatorBytes,
          ),
        });
        const imageSize = media.images.reduce(
          (sum, image) =>
            sum + Math.max(IMAGE_BLOCK_TOKENS * 4, Buffer.byteLength(JSON.stringify(image))),
          0,
        );
        const imageTokens = Math.ceil(imageSize / 4);
        const imageShortBytes = imageSize - remainingBytes - reservedWindowBytes;
        const imageShortTokens = imageTokens - remainingTokens - reservedTokens;
        if (
          !screenshotTried &&
          media.images.length &&
          serializedReplay &&
          replay !== undefined &&
          (imageShortBytes > 0 || imageShortTokens > 0)
        ) {
          const shrunk = boundReplayContext(
            serializedReplay,
            Buffer.byteLength(replay) - Math.max(0, imageShortBytes),
            estimateTextTokens(replay) - Math.max(0, imageShortTokens),
          );
          const newer = new Set(previous.slice(previous.indexOf(message) + 1));
          const newerText = serializedReplay.turns
            .filter((turn) => newer.has(turn.message))
            .map((turn) => turn.text)
            .join(PART_SEPARATOR);
          if (shrunk && shrunk.priority >= replayPriority && shrunk.text.endsWith(newerText)) {
            const freedBytes = Buffer.byteLength(replay) - Buffer.byteLength(shrunk.text);
            const freedTokens = estimateTextTokens(replay) - estimateTextTokens(shrunk.text);
            promptParts.splice(historyIndex - 1, 1, `${CONTEXT_HEADER}${shrunk.text}`);
            remainingBytes += freedBytes;
            remainingTokens += freedTokens;
            textBytes += freedBytes;
            replay = shrunk.text;
            replayPriority = shrunk.priority;
          }
        }
        screenshotTried ||= media.images.length > 0;
        const wholeText = media.text ? `${mediaHeader}${media.text}` : undefined;
        const wholeTextSize = wholeText ? Buffer.byteLength(wholeText) + separatorBytes : 0;
        const wholeTextTokens = wholeText ? estimateTextTokens(`${PART_SEPARATOR}${wholeText}`) : 0;
        const wholeFits =
          imageSize + wholeTextSize <= remainingBytes + reservedWindowBytes &&
          wholeTextSize <= textBytes + reservedTextBytes &&
          imageTokens + wholeTextTokens <= remainingTokens + reservedTokens;
        const imagesFit =
          imageSize <= remainingBytes + reservedWindowBytes &&
          imageTokens <= remainingTokens + reservedTokens;
        if (media.images.length && !imagesFit) {
          mediaOmitted = true;
        }
        const textByteRoom = Math.min(textBytes, remainingBytes - (imagesFit ? imageSize : 0));
        const textTokenRoom = remainingTokens - (imagesFit ? imageTokens : 0);
        const textFits = (candidate: string) =>
          Buffer.byteLength(candidate) + separatorBytes <= textByteRoom &&
          estimateTextTokens(`${PART_SEPARATOR}${candidate}`) <= textTokenRoom;
        let mediaText = wholeText;
        if (!wholeFits && media.text && mediaText && !textFits(mediaText)) {
          const sourceText = media.text;
          const body = (size: number) =>
            completeFileBlocksPrefix(truncateUtf8Prefix(sourceText, size)).trimEnd();
          const excerpt = (size: number) => `${mediaHeader}${body(size)}\n${ATTACHMENT_EXCERPT}`;
          const excerptBytes = largestFitting(Buffer.byteLength(sourceText), (size) =>
            textFits(excerpt(size)),
          );
          mediaText = body(excerptBytes) ? excerpt(excerptBytes) : undefined;
          mediaOmitted ||= mediaText === undefined;
        }
        const textSize = mediaText ? Buffer.byteLength(mediaText) + separatorBytes : 0;
        const textTokens = mediaText ? estimateTextTokens(`${PART_SEPARATOR}${mediaText}`) : 0;
        const admittedImages = imagesFit ? media.images : [];
        const admittedSize = admittedImages.length ? imageSize : 0;
        remainingBytes -= textSize + admittedSize;
        remainingTokens -= textTokens + (admittedImages.length ? imageTokens : 0);
        textBytes -= textSize;
        promptParts.splice(historyIndex, 0, ...(mediaText ? [mediaText] : []));
        images.unshift(...admittedImages);
      }
      const noticeFits = () =>
        remainingBytes + reservedWindowBytes >= noticeBytes &&
        textBytes + reservedTextBytes >= noticeBytes &&
        remainingTokens + reservedTokens >= noticeTokens;
      const priority = replayPriority;
      const noticeWanted = mediaOmitted && noticeFits();
      let noticeIndex = historyIndex;
      if (serializedReplay) {
        const wholeTurns = (serialized: string | undefined) => {
          if (serialized === undefined) {
            return 0;
          }
          let kept = 0;
          let end = serialized.length;
          for (let index = serializedReplay.turns.length - 1; index >= 0; index -= 1) {
            const turnText = serializedReplay.turns[index]?.text ?? "";
            const start = end - turnText.length;
            if (start < 0 || !serialized.startsWith(turnText, start)) {
              break;
            }
            kept += 1;
            if (
              start > 0 &&
              !serialized.startsWith(PART_SEPARATOR, start - PART_SEPARATOR.length)
            ) {
              break;
            }
            end = start - PART_SEPARATOR.length;
          }
          return kept;
        };
        const replaySize = replay === undefined ? 0 : Buffer.byteLength(replay);
        const replayCost = replay === undefined ? 0 : estimateTextTokens(replay);
        const frameBytes =
          replay === undefined ? Buffer.byteLength(CONTEXT_HEADER) + separatorBytes : 0;
        const reclaimed = boundReplayContext(
          serializedReplay,
          replaySize +
            Math.min(
              textBytes + reservedTextBytes,
              remainingBytes + reservedWindowBytes - frameBytes,
            ),
          replayCost + remainingTokens + reservedTokens,
        );
        const gained =
          reclaimed?.priority === priority ? wholeTurns(reclaimed.text) - wholeTurns(replay) : 0;
        if (
          reclaimed !== undefined &&
          (reclaimed.priority > priority ||
            (reclaimed.priority === priority &&
              (gained > 0 ||
                (!noticeWanted && gained === 0 && Buffer.byteLength(reclaimed.text) > replaySize))))
        ) {
          promptParts.splice(
            replay === undefined ? historyIndex : historyIndex - 1,
            replay === undefined ? 0 : 1,
            `${CONTEXT_HEADER}${reclaimed.text}`,
          );
          noticeIndex += replay === undefined ? 1 : 0;
          textBytes -= Buffer.byteLength(reclaimed.text) - replaySize;
          remainingBytes -= Buffer.byteLength(reclaimed.text) - replaySize + frameBytes;
          remainingTokens -= estimateTextTokens(reclaimed.text) - replayCost;
        }
      }
      if (mediaOmitted && noticeFits()) {
        promptParts.splice(noticeIndex, 0, mediaOmittedNotice);
      }
    }
    assertActive();
    const emit = (
      update: AgentEvent,
      assistantProjection?: { itemId: string; text: string; replace: boolean },
    ) => {
      const event = { runId: input.runId, sessionKey, sessionId: input.sessionId, ...update };
      if (assistantProjection) {
        emitAgentEventWithAssistantSourceIfCurrent(event, undefined, assistantProjection);
      } else {
        emitAgentEvent(event);
      }
      return input.onAgentEvent?.(update);
    };
    const { emitExecutionPhaseOnce } = createAgentHarnessAttemptLifecycle({
      attempt: input,
      backend: "acpx",
      startedAtMs,
      state: { lifecycleStarted: false, lifecycleTerminalEmitted: false },
      emitEvent: async (event) => {
        await emit(event);
      },
    });
    const promptText = promptParts.join(PART_SEPARATOR);
    emitExecutionPhaseOnce("context_assembled", { phase: "context_assembled" });
    if (
      prepared.status.availableCommands?.some((command) => command.name === "compact") &&
      sameNativeContext &&
      input.contextTokenBudget &&
      measured?.state === "available" &&
      shouldCompact(
        measured.promptTokens + estimateTextTokens(promptText) + images.length * IMAGE_BLOCK_TOKENS,
        input.contextTokenBudget,
        {
          enabled: input.config?.agents?.defaults?.compaction?.enabled !== false,
          reserveTokens: Math.min(20_000, input.contextTokenBudget / 4),
          keepRecentTokens: 0,
        },
      )
    ) {
      compacting = true;
      const compactFailure = await sendAcpCompact({
        runtime,
        handle: prepared.handle,
        sessionId: input.sessionId,
        label: params.label,
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(
            Math.min(resolveCompactionTimeoutMs(input.config), Math.floor(input.timeoutMs / 2)),
          ),
        ]),
        assertActive,
      })
        .then((result) => (result.ok ? undefined : result.reason), formatErrorMessage)
        .finally(() => {
          compacting = false;
        });
      assertActive();
      if (compactFailure) {
        params.logger?.warn(`${params.label} budget compaction: ${compactFailure}`);
      }
    }
    const requestApproval: AcpPermissionHandler = async (request, context) => {
      try {
        assertActive();
        const decision = await resolveAcpPermissionRequest({
          approvals: hostCapabilityApprovals(input.hostCapabilities),
          label: params.label,
          request,
          signal: AbortSignal.any([signal, context.signal]),
          onUnresolved: "deny",
        });
        assertActive();
        const allowed =
          decision?.outcome === "selected" &&
          request.raw.options.some(
            (option) => option.optionId === decision.optionId && option.kind === "allow_once",
          );
        denied ||= !allowed;
        return decision ?? denyPermissionOnce(request);
      } catch (error) {
        if (!signal.aborted && !context.signal.aborted) {
          approvalFailure = toErrorObject(error, "Native approval request failed");
        }
        denied = true;
        return { outcome: "cancel" };
      }
    };
    const openclawToolTitles = new Map(
      toolNames.flatMap((name) =>
        LOOPBACK_TOOL_TITLE_PREFIXES.map((prefix) => [`${prefix}${name}`, name] as const),
      ),
    );
    const onPermissionRequest: AcpPermissionHandler = async (request, context) => {
      replaySafe = false;
      // Prefer the exact tool name when the agent sends one: Antigravity titles
      // OpenClaw calls "Run mcp_openclaw_<tool>", and a native command's title
      // is its command line, so neither title may pass as an OpenClaw tool.
      const toolName = asOptionalRecord(request.raw.toolCall)?.name;
      if (
        openclawToolTitles.has(
          typeof toolName === "string" ? toolName : (request.raw.toolCall.title ?? ""),
        )
      ) {
        return { outcome: "allow_once" };
      }
      if (contained) {
        denied = true;
        return denyPermissionOnce(request);
      }
      return fullAccess
        ? { outcome: "allow_once" }
        : awaitUser(() => requestApproval(request, context));
    };
    const requestId = `${requestAnchor}:acp:${randomUUID()}`;
    const assistantItemId = `${requestId}:acp:assistant`;
    const elicit = createLazyAcpElicitationHandler({
      sourceSessionKey: sessionKey,
      targetSessionKey: sessionKey,
      outerRequestId: requestId,
      agentId,
      runId: input.runId,
      delivery: input,
      isActive: () => !signal.aborted,
    });
    const liveItemId = () => `${requestId}:acp:text:${textIndex}`;
    const settledText = () =>
      (!segmentText || !segmentMayBeSilent || segmentText.trim() === "No"
        ? visibleText()
        : text
      ).trimEnd();
    saveText = async () => {
      const finished = settledText();
      const unsaved = unsavedText(finished).trim();
      if (!unsaved || input.silentExpected) {
        return;
      }
      const itemId = liveItemId();
      const commentaryId = `${requestId}:acp:commentary:${++commentaryIndex}`;
      savedPiece = { itemId, commentaryId, text: unsaved };
      savedText = finished;
      textIndex += 1;
      publishedLength = 0;
      const message = {
        role: "assistant" as const,
        provider: input.provider,
        model: input.modelId,
        api: input.model.api,
        content: [{ type: "text" as const, text: unsaved }],
        stopReason: "toolUse" as const,
        timestamp: Date.now(),
        usage: makeZeroUsageSnapshot(),
        idempotencyKey: itemId,
        openclawStreamFallback: {
          source: "segment",
          itemId: commentaryId,
          replacementText: unsaved,
        },
      };
      await history.append([message], { itemIds: [itemId] });
      assertActive();
    };
    let textBeforeTool = false;
    let anonymousToolIndex = 0;
    const publishText = async (next: string) => {
      if (pendingNewAssistantStream) {
        if (!next) {
          return;
        }
        await drainPartialReply();
        pendingNewAssistantStream = false;
        assistantMessageIndex += 1;
        publishedLength = 0;
        const superseded = savedPiece;
        savedPiece = undefined;
        if (hasPublishedAssistantText && superseded) {
          await emit(
            {
              stream: "item",
              data: {
                kind: "preamble",
                itemId: superseded.commentaryId,
                phase: "end",
                progressText: superseded.text,
              },
            },
            { itemId: superseded.itemId, text: "", replace: true },
          );
          assertActive();
        }
        await input.onAssistantMessageStart?.();
        assertActive();
      }
      const live = unsavedText(next);
      if (live.length === publishedLength) {
        return;
      }
      const replace = hasPublishedAssistantText && publishedLength === 0;
      const delta = replace ? "" : live.slice(publishedLength);
      publishedLength = live.length;
      hasPublishedAssistantText = true;
      textBeforeTool ||= Boolean((replace ? live : delta).trim());
      if (live.trim()) {
        emitExecutionPhaseOnce("assistant_output_started", { phase: "assistant_output_started" });
      }
      await emit({
        stream: "assistant",
        data: {
          text: live,
          delta,
          itemId: liveItemId(),
          replaceable: true,
          ...(replace ? { replace: true } : {}),
        },
      });
      assertActive();
      queuePartialReply(next);
    };
    const toolCalls = createAcpToolCallProjection({
      label: params.label,
      requestId,
      attribution: { api: input.model.api, provider: input.provider, modelId: input.modelId },
      save: async (group) => {
        await history.append(group);
        assertActive();
      },
      openclawToolTitles,
      takeFollowsAssistantText: () => {
        const follows = textBeforeTool;
        textBeforeTool = false;
        return follows;
      },
      emit: async (update) => {
        if (update.stream === "tool" && update.data.phase === "start") {
          const toolCallId =
            typeof update.data.toolCallId === "string" ? update.data.toolCallId : undefined;
          const itemId = typeof update.data.itemId === "string" ? update.data.itemId : toolCallId;
          const tool = typeof update.data.name === "string" ? update.data.name : undefined;
          emitExecutionPhaseOnce(`tool:id:${toolCallId ?? itemId ?? toolUpdates.size}`, {
            phase: "tool_execution_started",
            ...(tool ? { tool } : {}),
            ...(toolCallId ? { toolCallId } : {}),
            ...(itemId ? { itemId } : {}),
          });
        }
        await emit(update);
        assertActive();
      },
    });
    const delivered = loopback?.finalSourceReplySignal;
    const stopPrompt = () => promptStop.abort();
    const finishDeliveredPrompt = () => {
      decideSteerGate("closed");
      clearTimeout(timer);
      void loopback?.close().then(stopPrompt, stopPrompt);
    };
    if (delivered?.aborted) {
      finishDeliveredPrompt();
    } else {
      delivered?.addEventListener("abort", finishDeliveredPrompt, { once: true });
    }
    const turn: AcpRuntimeTurnInput &
      Pick<AcpxRuntimeTurnInput, "onPermissionRequest" | "assertActive"> = {
      handle: prepared.handle,
      text: promptText,
      mode: "prompt",
      requestId,
      signal: AbortSignal.any([signal, promptStop.signal]),
      assertActive,
      onPermissionRequest,
      onElicitation: (request, context) => {
        replaySafe = false;
        return awaitUser(() => elicit(request, context));
      },
      ...promptAttachments(images),
    };
    if (steerable) {
      steerTurn = turn;
    }
    const stream = {
      runtime,
      turn,
      eventGate: {
        get open() {
          return !signal.aborted && !partialDeliveryFailure;
        },
      },
      onBeforePrompt: assertActive,
      onEvent: (event) => {
        lastActivityAtMs = Date.now();
        if (event.type === "status") {
          contextTokens = asPositiveFiniteNumber(event.size) ?? contextTokens;
          contextUsed = asPositiveFiniteNumber(event.used) ?? contextUsed;
          if (event.tag === "usage_update" && params.agent === "antigravity") {
            fallbackBoundary = true;
          }
          const status = event.compaction?.status;
          if (status && (status === "in_progress") !== compacting) {
            compacting = status === "in_progress";
            void Promise.resolve(
              emit({
                stream: "compaction",
                data: compacting
                  ? { phase: "start" }
                  : { phase: "end", completed: status === "completed" },
              }),
            ).catch((error: unknown) =>
              log.warn(`compaction observer failed: ${formatErrorMessage(error)}`),
            );
          }
        }
      },
      onPromptStarted: () => {
        replaySafe = false;
        decideSteerGate(steerTurn !== undefined && !signal.aborted ? "ready" : "closed");
        lastActivityAtMs = Date.now();
        if (started) {
          return;
        }
        started = true;
        recorder?.markSentToProvider?.();
        if (handoffRecord) {
          emitContextHandoff({
            runId: input.runId,
            sessionKey,
            provider: input.provider,
            model: input.modelId,
            record: handoffRecord,
          });
        }
        if (!signal.aborted) {
          emitExecutionPhaseOnce("turn_accepted", { phase: "turn_accepted" });
        }
        input.onExecutionStarted?.();
      },
      onOutputEvent: async (
        event: Extract<AcpxRuntimeEvent, { type: "text_delta" | "tool_call" }>,
      ) => {
        replaySafe = false;
        assertActive();
        if (event.type === "text_delta") {
          if (delivered?.aborted) {
            return;
          }
          if (event.stream === "thought") {
            fallbackBoundary = true;
            reasoning += event.text;
            await input.onReasoningStream?.({ text: reasoning });
          } else {
            if (!assistantStarted) {
              assistantStarted = true;
              await input.onAssistantMessageStart?.();
              assertActive();
            }
            const messageBoundary =
              event.messageId && segmentMessageId
                ? event.messageId !== segmentMessageId
                : undefined;
            const sameIdentifiedSegment = Boolean(segmentText && messageBoundary === false);
            if (segmentText && (messageBoundary ?? fallbackBoundary)) {
              finishSegment();
              preserveSegmentSpacing =
                antigravity && messageBoundary === undefined && !toolBoundaryPending;
            }
            if (toolBoundaryPending && (!antigravity || event.messageId || event.text.trim())) {
              toolBoundaryPending = false;
              if (!sameIdentifiedSegment) {
                preToolEmitted = false;
                if (text.trim()) {
                  await saveText();
                  preToolFallbackText = text;
                  savedFallbackText = savedText;
                  savedText = "";
                  text = "";
                  requestTextStart = 0;
                  pendingNewAssistantStream = true;
                }
              }
            }
            fallbackBoundary = false;
            segmentMessageId = event.messageId ?? segmentMessageId;
            if (event.text.trim()) {
              segmentFirstAt = segmentFirstAt < 0 ? toolStarts : segmentFirstAt;
              segmentLastAt = toolStarts;
            }
            segmentText += event.text;
            if (segmentMayBeSilent) {
              segmentMayBeSilent = mayBecomeAcpSilentText(segmentText);
            }
            if (!segmentMayBeSilent) {
              await publishText(visibleText());
            }
          }
        } else {
          await drainPartialReply();
          fallbackBoundary = true;
          if (event.tag !== "tool_call_update") {
            toolStarts += 1;
          }
          if (text.trim() || segmentText.trim()) {
            toolBoundaryPending = true;
          }
          if (event.tag !== "tool_call_update" || toolCalls.isNew(event.toolCallId)) {
            await saveText();
          }
          const commentary = settledText().trim();
          if (commentary && !preToolEmitted && !delivered?.aborted && !input.silentExpected) {
            preToolEmitted = true;
            if (input.onCommentaryText) {
              await input.onCommentaryText({
                itemId:
                  savedPiece?.commentaryId ?? `${requestId}:acp:commentary:${++commentaryIndex}`,
                text: commentary,
              });
              assertActive();
            } else if (input.onBlockReply && input.onBlockReplyFlush) {
              await input.onBlockReply({ text: commentary });
              assertActive();
              await input.onBlockReplyFlush({ reason: "tool_start", assistantMessageIndex });
              assertActive();
            } else if (input.onBlockReply) {
              await input.onBlockReply({ text: commentary, isCommentary: true });
              assertActive();
            }
          }
          tools.observe(event);
          toolUpdates.set(event.toolCallId || Symbol("anonymous"), {
            toolName: event.title ?? event.kind ?? "tool",
            toolCallId: event.toolCallId,
            meta: event.text,
            isError: event.status === "failed",
          });
          if (!event.toolCallId) {
            anonymousToolIndex += 1;
            emitExecutionPhaseOnce(`tool:anonymous:${anonymousToolIndex}`, {
              phase: "tool_execution_started",
              tool: event.title ?? event.kind ?? "tool",
            });
          }
          await toolCalls.observe(event);
          await input.onToolResult?.({ text: event.text });
        }
      },
    } satisfies Parameters<typeof consumeAcpTurnStream>[0];
    let requestToolStart = 0;
    const takeBackendError = (mayRetry: boolean) => {
      if (!antigravity) {
        return undefined;
      }
      text = stripAgyCompletionMarker(text);
      const notice = AGY_NOTICE.exec(text);
      const body = notice?.[1] ?? "";
      const backend = AGY_BACKEND_ERROR.exec(body);
      const quota = AGY_INDIVIDUAL_QUOTA.exec(body);
      const verification =
        body === AGY_VERIFICATION_REQUIRED && toolUpdates.size === requestToolStart;
      if (
        !notice ||
        (!backend &&
          ((!quota && !verification) || text.slice(requestTextStart, notice.index).trim()))
      ) {
        return undefined;
      }
      text = text.slice(0, notice.index).trimEnd();
      if (isSilentReplyText(plainSilentLine(text))) {
        sawSilentSegment = true;
        text = "";
      }
      if (quota) {
        const [, countdown, days, hours, minutes, seconds] = quota;
        const retryAfterSeconds =
          Number(days ?? 0) * 86_400 +
          Number(hours ?? 0) * 3_600 +
          Number(minutes ?? 0) * 60 +
          Number(seconds ?? 0);
        return {
          retry: false,
          recordFailure: toolUpdates.size > 0,
          retryAfterMs: retryAfterSeconds * 1000,
          error: Object.assign(
            new Error(
              `429 Antigravity individual subscription quota reached.${countdown ? ` Resets in ${countdown}.` : ""}`,
            ),
            {
              status: 429,
              code: "RESOURCE_EXHAUSTED",
              ...(retryAfterSeconds > 0
                ? { headers: { "retry-after": String(retryAfterSeconds) } }
                : {}),
            },
          ),
        };
      }
      if (!backend) {
        return {
          retry: false,
          error: new Error(
            `${params.label} needs Google account verification (HTTP 403). The verification link is in Antigravity's log: search ${contained?.geminiDir ?? "~/.gemini"}/antigravity-cli/log/ for validation_url and open it in a browser signed in to that Google account.`,
            {
              cause: new ProviderAuthFailure("provider_unavailable", {
                providerDetail:
                  "Antigravity needs its Google account verified before it can answer. For now, choose another model or add a fallback model under Models in the OpenClaw app; to fix it, open the validation link from Antigravity's log on the OpenClaw computer.",
              }),
            },
          ),
        };
      }
      const [, code, httpStatus, message] = backend;
      const status = Number(httpStatus);
      return {
        retry:
          mayRetry &&
          (status === 429 ||
            status >= 500 ||
            (status === 404 &&
              Boolean(
                text || preToolFallbackText || sawSilentSegment || reasoning || toolUpdates.size,
              ))),
        error: Object.assign(
          new Error(`${params.label} backend error: ${code} (code ${httpStatus}): ${message}`),
          { status, code },
        ),
      };
    };
    if (refresh) {
      if (prepared.lastRequestId || prepared.status.sessionOrigin === "resume") {
        throw new Error("Native session refresh candidate already has conversation state.");
      }
      const assertRefreshCurrent = () => {
        assertActive();
        params.assertRefreshLaunchCurrent?.();
      };
      assertRefreshCurrent();
      publicationStarted = true;
      await params.bindings?.publish(bindingKey, refresh, assertRefreshCurrent);
      publicationCommitted = true;
      void retirePreviousBinding(refresh.expectedRevision);
      assertRefreshCurrent();
    }
    let outcome = await retryStaleHandle(consumeAcpTurnStream, stream, async () => {
      const refreshed = await prepareSession(contained, systemPromptAppend, prepared);
      turn.handle = refreshed.handle;
      antigravity = refreshed.advertisesAntigravity;
    });
    assertActive();
    if (partialDeliveryFailure) {
      throw partialDeliveryFailure.error;
    }
    const readGenerationError = () => {
      if (!antigravity || outcome.stopReason !== "end_turn") {
        return undefined;
      }
      const notice = readGenerationFailure(stripAgyCompletionMarker(joinedText()));
      if (notice?.modelUnavailable) {
        return new Error(
          `${params.label} could not resolve the selected model. Check the model selection before continuing.`,
        );
      }
      if (notice?.attempts) {
        return new Error(
          `${params.label} could not finish generating a response after ${notice.attempts} attempts.`,
        );
      }
      return undefined;
    };
    let generationError = readGenerationError();
    finishSegment();
    let backendError = takeBackendError(true);
    let retried = false;
    if (
      backendError?.retry &&
      !approvalFailure &&
      outcome.terminalStatus !== "cancelled" &&
      !promptStop.signal.aborted
    ) {
      await drainPartialReply();
      tools.retireCommands();
      await sleepWithAbort(AGY_RETRY_BACKOFF_MS, signal);
      assertActive();
      retried = true;
      requestTextStart = text.length;
      requestToolStart = toolUpdates.size;
      turn.text = AGY_RETRY_PROMPT;
      turn.requestId = retryRequestId(requestId);
      delete turn.attachments;
      outcome = await consumeAcpTurnStream(stream);
      assertActive();
      generationError = readGenerationError();
      finishSegment();
      backendError = takeBackendError(false);
    }
    decideSteerGate("closed");
    cancelled = outcome.terminalStatus === "cancelled" && !promptStop.signal.aborted;
    if (backendError && (!backendError.recordFailure || approvalFailure || cancelled)) {
      backendFailed = true;
      throw approvalFailure ?? backendError.error;
    }
    const generationFailure = backendError?.error ?? (cancelled ? undefined : generationError);
    if (generationFailure) {
      text = "";
      reasoning = "";
    } else {
      if (
        !cancelled &&
        !retried &&
        toolStarts > 0 &&
        lastSilentAt === toolStarts &&
        lastVisibleAt < toolStarts
      ) {
        text = "";
        preToolFallbackText = "";
      }
      if (!text && preToolFallbackText) {
        text = preToolFallbackText;
        savedText = savedFallbackText;
        pendingNewAssistantStream = false;
      }
      if (antigravity) {
        text = stripAgyCompletionMarker(text);
      }
      if (!text && sawSilentSegment) {
        text = SILENT_REPLY_TOKEN;
      } else {
        await publishText(text);
      }
    }
    await drainPartialReply();
    if (approvalFailure) {
      throw approvalFailure;
    }
    clearTimeout(timer);
    toolFacts = await closeLoopback();
    assertActive();
    await toolCalls.settle();
    const emptyReply = !text.trim();
    if (!generationFailure && emptyReply && denied) {
      const message = `${params.label} could not complete this turn because permission was not granted.`;
      throw new AgentHarnessPreflightError(message, { userMessage: message });
    }
    if (
      !generationFailure &&
      ((emptyReply && !cancelled) ||
        (text === SILENT_REPLY_TOKEN &&
          (input.trigger === "cron" || cancelled) &&
          toolFacts?.didSendViaMessagingTool)) &&
      [...toolUpdates.values()].some((tool) => tool.isError) &&
      !toolFacts?.didDeliverSourceReplyViaMessageTool
    ) {
      text = `${params.label} reported a failed tool operation and did not return an answer.`;
    }
    const usageBudgetMs = Math.min(
      ACP_FINAL_USAGE_TIMEOUT_MS,
      Math.floor((startedAtMs + input.timeoutMs - Date.now()) / 2),
    );
    const usageSignal = AbortSignal.any([
      signal,
      usageBudgetMs > 0 ? AbortSignal.timeout(usageBudgetMs) : AbortSignal.abort(),
    ]);
    const finalStatus = await racePromiseWithAbortSignal(
      () => runtime.getStatus({ handle: turn.handle, signal: usageSignal }),
      usageSignal,
    ).catch((error: unknown) => {
      if (!signal.aborted) {
        log.warn("ACP turn completed without usage information", {
          runId: input.runId,
          ...(error instanceof AcpRuntimeError ? { code: error.detailCode ?? error.code } : {}),
        });
      }
      return undefined;
    });
    const [firstUsage, retryUsage] = [requestId, retryRequestId(requestId)].map(
      (id) => finalStatus?.usage?.perRequest?.[id],
    );
    const addUsage = (a: number | undefined, b: number | undefined) =>
      a === undefined || b === undefined ? (a ?? b) : a + b;
    const requestTotal = (request: NonNullable<typeof firstUsage>) =>
      request.totalTokens ??
      (request.inputTokens ?? 0) +
        (request.outputTokens ?? 0) +
        (request.cachedReadTokens ?? 0) +
        (request.cachedWriteTokens ?? 0);
    const usage =
      firstUsage && retryUsage
        ? {
            inputTokens: addUsage(firstUsage.inputTokens, retryUsage.inputTokens),
            outputTokens: addUsage(firstUsage.outputTokens, retryUsage.outputTokens),
            cachedReadTokens: addUsage(firstUsage.cachedReadTokens, retryUsage.cachedReadTokens),
            cachedWriteTokens: addUsage(firstUsage.cachedWriteTokens, retryUsage.cachedWriteTokens),
            thoughtTokens: addUsage(firstUsage.thoughtTokens, retryUsage.thoughtTokens),
            totalTokens: requestTotal(firstUsage) + requestTotal(retryUsage),
          }
        : (firstUsage ?? retryUsage);
    assertActive();
    const inputTokens = usage?.inputTokens ?? 0;
    const outputTokens = usage?.outputTokens ?? 0;
    const cacheReadTokens = usage?.cachedReadTokens ?? 0;
    const cacheWriteTokens = usage?.cachedWriteTokens ?? 0;
    // The transcript requires numeric counters, but a missing read is not a
    // measured miss. Keep the unmeasured part of a retry out of the hit rate.
    const unmeasured = (request: typeof firstUsage) =>
      request && request.cachedReadTokens === undefined
        ? (request.inputTokens ?? 0) + (request.cachedWriteTokens ?? 0)
        : 0;
    const cacheGap = unmeasured(firstUsage) + unmeasured(retryUsage);
    const cacheCoverage =
      usage?.cachedReadTokens === undefined || cacheGap > 0
        ? {
            cacheTelemetry: { state: "unavailable" as const },
            ...(usage?.cachedReadTokens !== undefined ? { cacheUnmeasuredInput: cacheGap } : {}),
          }
        : {};
    const totalTokens =
      usage?.totalTokens ?? inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
    const contextUsage =
      contextUsed !== undefined
        ? {
            state: "available" as const,
            promptTokens: contextUsed,
            totalTokens: contextUsed,
          }
        : undefined;
    if (usage || contextUsage) {
      attemptUsage = {
        ...(usage
          ? {
              input: inputTokens,
              output: outputTokens,
              ...(usage.cachedReadTokens !== undefined
                ? { cacheRead: usage.cachedReadTokens }
                : {}),
              ...(usage.cachedWriteTokens !== undefined
                ? { cacheWrite: usage.cachedWriteTokens }
                : {}),
              total: totalTokens,
              ...cacheCoverage,
              ...(usage.thoughtTokens !== undefined
                ? { reasoningTokens: usage.thoughtTokens }
                : {}),
            }
          : {}),
        ...(contextUsage ? { contextUsage } : {}),
      };
    }
    assistant = {
      role: "assistant",
      provider: input.provider,
      model: input.modelId,
      api: input.model.api,
      content: [
        ...(reasoning ? [{ type: "thinking" as const, thinking: reasoning }] : []),
        ...(text ? [{ type: "text" as const, text }] : []),
      ],
      stopReason: generationFailure
        ? "error"
        : cancelled
          ? "aborted"
          : outcome.stopReason === "max_tokens"
            ? "length"
            : "stop",
      ...(generationFailure ? { errorMessage: generationFailure.message } : {}),
      ...(backendError?.retryAfterMs ? { retryAfterMs: backendError.retryAfterMs } : {}),
      timestamp: Date.now(),
      usage: {
        input: inputTokens,
        output: outputTokens,
        cacheRead: cacheReadTokens,
        cacheWrite: cacheWriteTokens,
        ...cacheCoverage,
        totalTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        ...(contextUsage ? { contextUsage } : {}),
      },
    };
    const unsaved = unsavedText(text);
    const saved = {
      ...assistant,
      ...(text && !unsaved
        ? {
            openclawDisplayContent: assistant.content.filter((block) => block.type !== "text"),
            excludeFromContext: true,
          }
        : {
            content: assistant.content.map((block) =>
              block.type === "text" ? { ...block, text: unsaved } : block,
            ),
          }),
      idempotencyKey: assistantItemId,
    };
    const [written] = await history.append(
      [handoffRecord ? withContextHandoff(saved, handoffRecord) : saved],
      { itemIds: [liveItemId()] },
    );
    if (written?.message.role !== "assistant") {
      throw new Error("ACP assistant transcript was not committed");
    }
    assistant = { ...written.message, content: assistant.content };
    assistantIdempotencyKey = assistantItemId;
    terminalAnchor = written.anchor;
    failure = generationFailure;
    messages = (
      await SessionManager.openModelContextAsync(transcript, {
        cwd: input.workspaceDir,
        through: terminalAnchor,
        forkRead: "history",
      })
    ).buildSessionContext().messages;
  } catch (error) {
    failure = error;
    finishSegment();
    try {
      await drainPartialReply();
    } catch (deliveryError) {
      if (!signal.aborted) {
        failure = deliveryError;
      }
    }
  } finally {
    settled = true;
    decideSteerGate("closed");
    clearTimeout(timer);
    if (failure || signal.aborted) {
      if (refresh) {
        try {
          if (
            await params.bindings?.abandon(bindingKey, refresh, () =>
              params.generationSignal.throwIfAborted(),
            )
          ) {
            if (refreshHandle) {
              await runtime.close({ handle: refreshHandle, reason: "abandoned-session-refresh" });
            }
          }
        } catch {
          log.warn("Could not release an uncommitted ACP refresh", { runId: input.runId });
        }
      }
      await abandonPreflight();
    }
    toolFacts = (await closeLoopback()?.catch(() => undefined)) ?? toolFacts;
    if (activeRegistered) {
      clearActiveEmbeddedRun(
        input.sessionId,
        activeRun,
        sessionKey,
        input.sessionFile,
        undefined,
        activeAttachment,
      );
    }
  }

  const { toolCallCount = 0, ...deliveredFacts } = toolFacts ?? {};
  const toolMetas = [...toolUpdates.values()];
  const result: EmbeddedRunAttemptResult = {
    terminal: timedOut
      ? { kind: "timeout", phase: "prompt", source: "runtime", aborted: true }
      : signal.aborted || cancelled
        ? { kind: "aborted", source: "external" }
        : failure
          ? { kind: "failed", source: "prompt", error: failure }
          : { kind: "ok" },
    sessionIdUsed: input.sessionId,
    sessionFileUsed: input.sessionFile,
    agentHarnessId: params.harnessId,
    runtimeModelSelection: { provider: input.provider, model: input.modelId },
    ...(contextTokens
      ? input.authoredContextTokenCap === undefined
        ? { contextTokens, contextTokensSource: "runtime" }
        : {
            contextTokens: Math.min(contextTokens, input.authoredContextTokenCap),
            contextTokensSource: "runtime-configured",
          }
      : {}),
    messagesSnapshot: messages,
    assistantTexts: text ? [text] : [],
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    ...(assistant?.stopReason === "error" ? { currentAttemptCompletedAssistant: assistant } : {}),
    ...(attemptUsage ? { attemptUsage } : {}),
    ...(assistantIdempotencyKey
      ? {
          assistantTranscriptOwned: true,
          assistantTranscriptIdempotencyKey: assistantIdempotencyKey,
          contextEngineTerminalAnchor: terminalAnchor,
        }
      : {}),
    toolMetas,
    didSendViaMessagingTool: false,
    messagingToolSentTexts: [],
    messagingToolSentMediaUrls: [],
    messagingToolSentTargets: [],
    ...deliveredFacts,
    cloudCodeAssistFormatError: false,
    replayMetadata: {
      hadPotentialSideEffects: toolMetas.length > 0 || toolCallCount > 0,
      replaySafe: replaySafe || (backendFailed && toolUpdates.size === 0),
    },
    itemLifecycle: {
      startedCount: toolMetas.length,
      completedCount: failure ? 0 : toolMetas.length,
      activeCount: 0,
    },
  };
  const terminal = result.terminal;
  const agentEnd = {
    event: {
      runId: input.runId,
      messages: result.messagesSnapshot,
      success: terminal.kind === "ok",
      error:
        terminal.kind === "failed"
          ? formatErrorMessage(terminal.error)
          : terminal.kind === "timeout"
            ? "ACP turn timed out."
            : undefined,
      durationMs: Date.now() - startedAtMs,
    },
    ctx: {
      ...hookContext,
      foregroundPromptContext: buildEmbeddedForegroundPromptContext(
        { ...input, agentId },
        input.agentDir ?? resolveAgentDir(input.config ?? {}, agentId),
      ),
      compacted: false,
    },
    ...(terminalAnchor ? { completedTurnSource: terminalAnchor } : {}),
  };
  if (!input.messageChannel && !input.messageProvider) {
    await awaitAgentEndSideEffects(agentEnd);
  } else {
    await runAgentEndSideEffectsAsync(agentEnd);
  }
  return result;
}

function resolveAcpSupportedThinkingLevel(params: {
  requested: string;
  offeredLevels: readonly string[] | undefined;
  currentValue?: string;
}): string | undefined {
  const { offeredLevels } = params;
  if (!offeredLevels?.length) {
    return undefined;
  }
  if (offeredLevels.includes(params.requested)) {
    return params.requested;
  }
  const normalizedRequested = normalizeThinkLevel(params.requested);
  const rawByNormalized = new Map<NonNullable<typeof normalizedRequested>, string>();
  for (const level of offeredLevels) {
    const normalized = normalizeThinkLevel(level);
    if (normalized && !rawByNormalized.has(normalized)) {
      rawByNormalized.set(normalized, level);
    }
  }
  if (normalizedRequested && rawByNormalized.size > 0) {
    const exact = rawByNormalized.get(normalizedRequested);
    if (exact !== undefined) {
      return exact;
    }
    const normalizedCurrent = params.currentValue
      ? normalizeThinkLevel(params.currentValue)
      : undefined;
    const defaultLevel =
      normalizedCurrent && rawByNormalized.has(normalizedCurrent) ? normalizedCurrent : undefined;
    const resolved = selectSupportedThinkingLevel({
      offeredLevels: [...rawByNormalized.keys()],
      level: normalizedRequested,
      defaultLevel,
    });
    const matched = rawByNormalized.get(resolved);
    if (matched !== undefined) {
      return matched;
    }
  }
  return params.currentValue && offeredLevels.includes(params.currentValue)
    ? params.currentValue
    : offeredLevels[0];
}
