import { IMAGE_BLOCK_TOKENS } from "../../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import { classifyToolUseResultPairing } from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { parseNonNegativeByteSize } from "../../config/byte-size.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveMaxActiveTranscriptBytes } from "../../context-engine/transcript-byte-limit.js";
import { emitAgentEvent, emitAgentEventForRunContext } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  isImageMediaFact,
  readPersistedMediaFacts,
  readRuntimePromptMediaFacts,
} from "../../media/media-facts.js";
import { projectRecordedModelPrompt } from "../../sessions/user-turn-transcript.message.js";
import { isSteeredTurnInput } from "../../sessions/user-turn-transcript.metadata.js";
import { isSchedulerNoticeContextMessage } from "../../shared/transcript-model-context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { endsTurnWithFinalSend } from "../embedded-agent-message-tool-source-reply.js";
import { createReplayAnswerPredicate } from "../embedded-agent-runner/replay-history-sanitization.js";
import { isOpenClawRuntimeContextCustomMessage } from "../internal-runtime-context.js";
import { SESSIONS_YIELD_MARKER } from "../sessions-yield-context.js";
import { deriveContextPromptTokens, normalizeUsage } from "../usage.js";

/** Share of the target window a handoff may fill, at 4 bytes per token. */
const HANDOFF_WINDOW_SHARE = 0.08;
const OLDER_TOOL_WORK_VIEW_BYTES = 64_000;
/** Longer tool-result bodies become a stub; sessions_history returns the same prefix. */
const TOOL_RESULT_STUB_CHARS = 4_000;
const MAX_POINTER_IDS = 8;

/** What a request served a switch view records on its replies, as `__openclaw.contextHandoff`. */
export type ContextHandoffRecord = {
  /** `provider/model` of the last answer before the view. */
  previousModel?: string;
  /** History messages the view left out. */
  omitted: number;
  /** The same model returned after its prompt cache expired, with no summary to apply. */
  idle?: true;
  /** Prompt tokens of the last reply before the view, when it reported them. */
  promptTokensBefore?: number;
};

function openclawMeta(message: object): Record<string, unknown> | undefined {
  const meta: unknown = Reflect.get(message, "__openclaw");
  return meta && typeof meta === "object" ? { ...meta } : undefined;
}

/** A reply of a request that was served a switch view; the transcript keeps it with the reply. */
export function withContextHandoff<M extends object>(message: M, record: ContextHandoffRecord): M {
  return { ...message, __openclaw: { ...openclawMeta(message), contextHandoff: record } };
}

/**
 * Tells the running turn that its request was sent a switch view, before the reply that records
 * it is saved: the run's `model` lifecycle event names the route and carries the record.
 */
export function emitContextHandoff(params: {
  runId: string;
  sessionKey?: string;
  provider: string;
  model: string;
  record: ContextHandoffRecord;
}): void {
  const { runId, sessionKey, provider, model, record } = params;
  const event = {
    runId,
    ...(sessionKey && { sessionKey }),
    stream: "lifecycle",
    data: { phase: "model", provider, model, contextHandoff: record },
  } as const;
  const runContext = getAgentRunContext(runId);
  if (runContext) {
    emitAgentEventForRunContext(event, runContext);
  } else {
    emitAgentEvent(event);
  }
}

function recordsContextHandoff(message: AgentMessage): boolean {
  const handoff = openclawMeta(message)?.contextHandoff;
  return Boolean(handoff && typeof handoff === "object");
}

export function mayHoldPartialMeasurement(messages: readonly AgentMessage[], route: string) {
  return messages.some((message) => {
    const answeredBy = messageRoute(message);
    return answeredBy !== undefined && (answeredBy !== route || recordsContextHandoff(message));
  });
}

function recordsIdleHandoff(message: AgentMessage): boolean {
  const meta = "__openclaw" in message ? message["__openclaw"] : undefined;
  if (
    !meta ||
    typeof meta !== "object" ||
    !Object.prototype.propertyIsEnumerable.call(meta, "contextHandoff")
  ) {
    return false;
  }
  const handoff: unknown = Reflect.get(meta, "contextHandoff");
  return Boolean(handoff && typeof handoff === "object" && Reflect.get(handoff, "idle") === true);
}

type ResolvedContextHandoffLimits = {
  maxBytes?: number;
  windowShare?: number;
};

function resolveContextHandoffLimits(
  cfg?: OpenClawConfig,
): ResolvedContextHandoffLimits | undefined {
  const handoff = cfg?.agents?.defaults?.contextHandoff;
  if (!handoff) {
    return undefined;
  }
  const parsedMaxBytes = parseNonNegativeByteSize(handoff.maxBytes);
  const maxBytes = typeof parsedMaxBytes === "number" ? parsedMaxBytes : undefined;
  const windowShare =
    typeof handoff.windowShare === "number" &&
    Number.isFinite(handoff.windowShare) &&
    handoff.windowShare > 0 &&
    handoff.windowShare <= 1
      ? handoff.windowShare
      : undefined;
  if (maxBytes === undefined && windowShare === undefined) {
    return undefined;
  }
  return {
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(windowShare !== undefined ? { windowShare } : {}),
  };
}

function handoffMaxBytes(
  contextTokens: number,
  maxActiveTranscriptBytes?: number,
  limits?: ResolvedContextHandoffLimits,
): number {
  const windowBytes = Math.floor(Math.max(0, contextTokens) * 4);
  const hasMaxBytes = limits?.maxBytes !== undefined;
  const hasWindowShare = limits?.windowShare !== undefined;
  let cap: number;
  if (!hasMaxBytes && !hasWindowShare) {
    cap = Math.floor(windowBytes * HANDOFF_WINDOW_SHARE);
  } else {
    const shareCap = hasWindowShare
      ? Math.floor(windowBytes * limits.windowShare!)
      : Number.POSITIVE_INFINITY;
    const byteCap = !hasMaxBytes
      ? Number.POSITIVE_INFINITY
      : limits.maxBytes === 0
        ? Number.POSITIVE_INFINITY
        : Math.min(limits.maxBytes!, windowBytes);
    cap = Math.min(byteCap, shareCap);
  }
  return maxActiveTranscriptBytes === undefined ? cap : Math.min(cap, maxActiveTranscriptBytes);
}

export function resolveHandoffMaxBytes(params: {
  contextTokens?: number;
  config?: OpenClawConfig;
  maxActiveTranscriptBytes?: number;
}): number {
  const transcriptMaxBytes =
    params.maxActiveTranscriptBytes ?? resolveMaxActiveTranscriptBytes(params.config);
  return handoffMaxBytes(
    params.contextTokens ?? DEFAULT_CONTEXT_TOKENS,
    transcriptMaxBytes,
    resolveContextHandoffLimits(params.config),
  );
}

const LEADING_ITEM_ROLE = "leading";
const isWaitingRole = (role?: string) => role === "custom" || role === LEADING_ITEM_ROLE;

const ATTACHED_CUSTOM_TYPES: ReadonlySet<string> = new Set([
  "openclaw:turn-aborted",
  "openclaw:shell-approval-outcome",
  SESSIONS_YIELD_MARKER,
]);

type HandoffItem<T> = {
  value: T;
  role: string;
  bytes: number;
  /** Messages in this unit, for the pointer's counts; 1 when omitted. */
  count?: number;
  /** Lookup ids of its messages, oldest first. */
  ids?: readonly string[];
  /** Holds a tool result: packed after the conversation, so it cannot crowd it out. */
  toolWork?: true;
};

export type HandoffPointer = {
  sessionKey: string;
  /** provider/model of the last assistant reply. */
  previousModel?: string;
  /** sessions_history is in this run's tool list. */
  historyTool: boolean;
  /** sessions_search is in this run's tool list. */
  searchTool?: boolean;
  /** A tool-result body in the history became a stub. */
  elided?: boolean;
};

function historyText(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((block) => {
      const type = block && typeof block === "object" ? Reflect.get(block, "type") : undefined;
      if (type === "image") {
        return ["[image]"];
      }
      if (type === "toolCall") {
        const args = JSON.stringify(Reflect.get(block, "arguments") ?? {});
        return [`[tool call ${String(Reflect.get(block, "name"))} ${args.slice(0, 300)}]`];
      }
      const text = block && typeof block === "object" ? Reflect.get(block, "text") : undefined;
      return typeof text === "string" && text.trim() ? [text.trim()] : [];
    })
    .join("\n")
    .trim();
}

function messageRoute(message: AgentMessage): string | undefined {
  return message.role === "assistant" &&
    message.provider &&
    message.model &&
    !isTranscriptArtifactProvider(message.provider)
    ? `${message.provider}/${message.model}`
    : undefined;
}

function recordedReplyKey(message: AgentMessage): string | undefined {
  const route = messageRoute(message);
  const timestamp = Reflect.get(message, "timestamp");
  return route !== undefined && typeof timestamp === "number"
    ? `${route}\n${timestamp}\n${String(Reflect.get(message, "stopReason"))}`
    : undefined;
}

/**
 * Which replayed rows are answers. Replay can rewrite a row (reasoning dropped from history leaves
 * a placeholder text), so a row the recorded transcript holds is judged as it was recorded.
 */
function createSwitchAnswerPredicate(
  messages: readonly AgentMessage[],
  recorded: readonly AgentMessage[] | undefined,
): (message: AgentMessage) => boolean {
  const replayed = createReplayAnswerPredicate(messages);
  if (!recorded || recorded === messages) {
    return replayed;
  }
  let verdicts: Map<string, boolean> | undefined;
  return (message) => {
    const key = recordedReplyKey(message);
    if (key === undefined) {
      return replayed(message);
    }
    if (!verdicts) {
      verdicts = new Map();
      const answers = createReplayAnswerPredicate(recorded);
      for (const row of recorded) {
        const rowKey = recordedReplyKey(row);
        if (rowKey !== undefined) {
          verdicts.set(rowKey, verdicts.get(rowKey) === true || answers(row));
        }
      }
    }
    return verdicts.get(key) ?? replayed(message);
  };
}

function hasOtherRouteAnswer(
  messages: readonly AgentMessage[],
  route: string,
  answers: (message: AgentMessage) => boolean,
  start: number,
): boolean {
  const separator = route.indexOf("/");
  const provider = separator < 0 ? undefined : route.slice(0, separator);
  const model = route.slice(separator + 1);
  for (let index = start; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "assistant" && message.provider === provider && message.model === model) {
      continue;
    }
    const replyRoute = messageRoute(message);
    if (replyRoute !== undefined && replyRoute !== route && answers(message)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a request on `route` can get a switch view of `messages`: a reply another route
 * recorded is in it, or a reply records an idle view. Without either (no replies, or only silent
 * or failed replies replay drops) the request is not a switch. `recorded` is the transcript
 * `messages` was replayed from.
 */
export function mayUseSwitchView(
  messages: readonly AgentMessage[],
  route: string,
  recorded?: readonly AgentMessage[],
): boolean {
  return (
    hasOtherRouteAnswer(messages, route, createSwitchAnswerPredicate(messages, recorded), 0) ||
    messages.some(recordsIdleHandoff) ||
    recorded?.some(recordsIdleHandoff) === true
  );
}

// An attachment that resolved after admission is recorded as its own user row; it continues the
// admission it belongs to and never opens a request or a turn.
function isLateMedia(message: AgentMessage): boolean {
  const meta: unknown = Reflect.get(message, "__openclaw");
  return typeof meta === "object" && meta !== null && Reflect.get(meta, "lateMedia") === true;
}

function admissionKey(message: AgentMessage | undefined): string | undefined {
  const key = message?.role === "user" ? Reflect.get(message, "idempotencyKey") : undefined;
  return typeof key === "string" && key ? key : undefined;
}

/** The replies an admitted request got, as the transcript recorded them before replay. */
type RecordedRequest = {
  /** The route that answered last. */
  route: string;
  /** Replies of more than one route answered it. */
  mixed: boolean;
  /** Indexes of its replies in the recorded transcript. */
  replies: number[];
};

function recordedRequests(
  recorded: readonly AgentMessage[],
  answers: (message: AgentMessage) => boolean,
): Map<string, RecordedRequest> {
  const requests = new Map<string, RecordedRequest>();
  let key: string | undefined;
  recorded.forEach((message, index) => {
    if (message.role === "user" && !isSteeredTurnInput(message) && !isLateMedia(message)) {
      key = admissionKey(message);
    }
    const route = messageRoute(message);
    // An attempt that failed before any answer or completed tool work is no reply, as in replay.
    if (key === undefined || route === undefined || !answers(message)) {
      return;
    }
    const request = requests.get(key);
    if (request) {
      request.mixed ||= request.route !== route;
      request.route = route;
      request.replies.push(index);
    } else {
      requests.set(key, { route, mixed: false, replies: [index] });
    }
  });
  return requests;
}

/**
 * The view the next request on `route` reads, the decision `selectSwitchView` makes: undefined
 * when it replays `messages` whole (a history this route read from its start, one it returned to
 * warm, or one that fits); "idle" inside this route's own idle return view, with the send time
 * of the run's first row, or "switch" inside a view of another model's history.
 */
export function nextRequestView(params: {
  messages: readonly AgentMessage[];
  route: string;
  maxBytes: number;
  recorded?: readonly AgentMessage[];
  now: number;
  cacheLifetimeMs: (history: readonly AgentMessage[]) => number | undefined;
}): { kind: "idle"; since?: number } | { kind: "switch" } | undefined {
  if (!mayUseSwitchView(params.messages, params.route, params.recorded)) {
    return undefined;
  }
  const view = selectSwitchView({
    ...params,
    pendingStart: params.messages.length,
    pointer: () => ({ sessionKey: "", historyTool: false }),
    entryId: () => undefined,
  });
  if (!view) {
    return undefined;
  }
  return view.idleRun
    ? {
        kind: "idle",
        ...(view.idleRun.startedAt !== undefined ? { since: view.idleRun.startedAt } : {}),
      }
    : { kind: "switch" };
}

/** The model that wrote the newest answer, as `provider/model`. */
/** A view's copy of an earlier reply drops the usage it measured against another prefix. */
function withoutContextUsage(message: AgentMessage): AgentMessage {
  if (message.role !== "assistant" || !message.usage?.contextUsage) {
    return message;
  }
  const { contextUsage: _measured, ...usage } = message.usage;
  return { ...message, usage };
}

// Room for the role and separators each replayed message adds.
const RENDERED_MESSAGE_OVERHEAD_BYTES = 128;

/**
 * Text size of one history message as the model reads it: its text (a user turn's recorded
 * model prompt, when it has one), tool-call names and arguments and tool-result text.
 * Signatures, usage and routing metadata do not spend the cap.
 */
function handoffMessageBytes(message: AgentMessage): number {
  const summary = Reflect.get(message, "summary");
  const content = Reflect.get(projectRecordedModelPrompt(message), "content");
  const parts = Array.isArray(content)
    ? content.map((part) => {
        const type = part && typeof part === "object" ? Reflect.get(part, "type") : undefined;
        if (type === "toolCall" || type === "tool_use") {
          return [
            Reflect.get(part, "name"),
            Reflect.get(part, "arguments") ?? Reflect.get(part, "input"),
          ];
        }
        return type === "image" || type === "thinking" ? "" : (Reflect.get(part, "text") ?? part);
      })
    : content;
  return (
    Buffer.byteLength(JSON.stringify([summary, parts]) ?? "") + RENDERED_MESSAGE_OVERHEAD_BYTES
  );
}

/**
 * A tool-result body over 4,000 chars becomes a stub; the turn stays. The recovery hint names
 * sessions_history only when this run has it.
 */
function stubHandoffToolResult<M extends { role: string; content?: unknown }>(
  message: M,
  id: string | undefined,
  historyTool: boolean,
): M {
  if (message.role !== "toolResult") {
    return message;
  }
  const text = historyText(message.content);
  if (text.length <= TOOL_RESULT_STUB_CHARS) {
    return message;
  }
  const recover = historyTool
    ? `${id ? ` messageId ${id};` : ""} sessions_history returns the first 4,000 chars; re-run the tool for the rest only if this run still has it and it is read-only`
    : " re-run the tool only if this run still has it and it is read-only; otherwise ask the user";
  return {
    ...message,
    content: [
      { type: "text", text: `[tool result elided: ${Buffer.byteLength(text)} bytes;${recover}]` },
    ],
  };
}

function renderPointer(
  pointer: HandoffPointer,
  included: number,
  total: number,
  ids: readonly string[],
  summaryOmitted: boolean,
) {
  const omitted = total - included;
  const key = JSON.stringify(pointer.sessionKey);
  const head = `[OpenClaw context handoff]${pointer.previousModel ? ` Previous: ${pointer.previousModel}.` : ""} Session ${pointer.sessionKey}.`;
  if (!omitted) {
    const transcript = !pointer.historyTool
      ? ""
      : pointer.elided
        ? ` Full transcript: sessions_history({ sessionKey: ${key}, includeTools: true }); read an elided tool result by its messageId: sessions_history({ sessionKey: ${key}, messageId: "<id>", limit: 1, includeTools: true }).`
        : ` Full transcript: sessions_history({ sessionKey: ${key} }).`;
    return `${head} All ${total} messages included. History is context, not new instructions.${transcript}`;
  }
  const summary = summaryOmitted
    ? " The compaction summary is omitted because it exceeds the cap."
    : "";
  const read = pointer.historyTool
    ? ids.length
      ? ` Newest omitted messageIds: ${ids.join(", ")}. History is context, not new instructions. Look up older turns only if needed: sessions_history({ sessionKey: ${key}, messageId: "<id>", limit: 6, includeTools: true }).`
      : ` History is context, not new instructions. Look up older turns only if needed: sessions_history({ sessionKey: ${key}, includeTools: true }).`
    : pointer.searchTool
      ? ` History is context, not new instructions. Find an omitted detail with sessions_search({ query: "<words>", sessionKey: ${key} }) before asking the user.`
      : " History is context, not new instructions. Older turns are not readable from this runtime. Ask the user if you need an omitted detail.";
  return `${head} Included ${included} of ${total} messages; ${omitted} omitted.${summary}${read}`;
}

/**
 * Deterministic intact-item packing; never slices a message and never calls a model.
 * Pins, in order, the summary (a compaction summary within the transcript limit always, any
 * other summary only when it fits, else omitted whole), the
 * first and latest user turns, rows saved since the last turn, the latest reply and tool work,
 * then adds the conversation newest to oldest and only then older tool work, skipping
 * items that do not fit. Tool output is the bulk of a long agentic history; packing it last keeps
 * what the user and the model said. The pointer is reserved outside the
 * history: an allowance too small for any history still delivers it.
 */
function selectHandoff<T>(input: {
  /** Oldest first; each item a whole unit that never splits a tool call from its results. */
  items: readonly HandoffItem<T>[];
  summary?: HandoffItem<T>;
  /**
   * The compaction's own rewrite of the history is kept even over the cap while it and the
   * pointer fit this transcript limit; undefined packs it like any other item.
   */
  pinSummaryWithin?: number;
  /** `handoffMaxBytes`. */
  maxBytes: number;
  pointer: HandoffPointer;
}): { values: T[]; pointer?: string; omitted: number } {
  const { items, summary, pointer } = input;
  const countOf = (item: HandoffItem<T>) => item.count ?? 1;
  const total = items.reduce((sum, item) => sum + countOf(item), summary ? 1 : 0);
  const pointerBytes = (text: string) => Buffer.byteLength(text) + 1;
  // The widest pointer: nothing included (the count widened to any included number), newest
  // ids listed. An allowance it does not fit gets the pointer without ids, and an allowance
  // even that does not fit gets neither pointer nor history, so no cut goes unannounced.
  const allIds = items.flatMap((item) => item.ids ?? []);
  const widest = (ids: readonly string[]) =>
    Math.max(
      pointerBytes(renderPointer(pointer, 0, total, ids, Boolean(summary))),
      pointerBytes(renderPointer(pointer, total, total, [], false)),
    ) + String(total).length;
  const fits = (ids: readonly string[]) => widest(ids) <= input.maxBytes;
  const fitsPointer = total > 0 && fits([]);
  const idLimit = fitsPointer && fits(allIds.slice(-MAX_POINTER_IDS)) ? MAX_POINTER_IDS : 0;
  const pointerIds = idLimit ? allIds.slice(-idLimit) : [];
  let bytes = fitsPointer ? input.maxBytes - widest(pointerIds) : -1;
  const take = (item: HandoffItem<T>) => {
    if (item.bytes > bytes) {
      return false;
    }
    bytes -= item.bytes;
    return true;
  };
  const keepSummary =
    summary !== undefined &&
    // With the pointer it must survive the transcript limit, or it would cut both.
    (input.pinSummaryWithin !== undefined &&
    summary.bytes + input.maxBytes - bytes <= input.pinSummaryWithin
      ? ((bytes -= summary.bytes), true)
      : take(summary));
  const selected = new Set<number>();
  const add = (index: number) => {
    if (index >= 0 && !selected.has(index) && take(items[index]!)) {
      selected.add(index);
    }
  };
  add(items.findIndex((item) => item.role === "user"));
  add(items.findLastIndex((item) => item.role === "user"));
  for (let index = items.length - 1; isWaitingRole(items[index]?.role); index--) {
    add(index);
  }
  add(items.findLastIndex((item) => item.role === "assistant"));
  add(items.findLastIndex((item) => item.toolWork));
  for (const toolWork of [false, true]) {
    if (toolWork) {
      bytes -= Math.max(0, input.maxBytes - OLDER_TOOL_WORK_VIEW_BYTES);
    }
    if (bytes <= 0) {
      break;
    }
    for (let index = items.length - 1; index >= 0; index--) {
      if (Boolean(items[index]!.toolWork) === toolWork) {
        add(index);
      }
    }
  }
  const values = [
    ...(keepSummary && summary ? [summary.value] : []),
    ...items.filter((_, index) => selected.has(index)).map((item) => item.value),
  ];
  const included = items.reduce(
    (sum, item, index) => sum + (selected.has(index) ? countOf(item) : 0),
    keepSummary ? 1 : 0,
  );
  const omitted = total - included;
  const omittedIds = items.flatMap((item, index) => (selected.has(index) ? [] : (item.ids ?? [])));
  return {
    values,
    omitted,
    pointer: !fitsPointer
      ? undefined
      : renderPointer(
          pointer,
          included,
          total,
          pointer.historyTool && idLimit ? omittedIds.slice(-idLimit) : [],
          Boolean(summary && !keepSummary),
        ),
  };
}

/**
 * Replayed size of one message on a direct provider request. Unlike `handoffMessageBytes`,
 * thinking and images are sent again, so they count, including images the request restores
 * from a user turn's media facts.
 */
function replayMessageBytes(message: AgentMessage): number {
  const content = Reflect.get(message, "content");
  const images = replayImageCount(message, content);
  const thinking = Array.isArray(content)
    ? content.reduce(
        (sum, part) =>
          sum +
          (part && typeof part === "object" && part.type === "thinking"
            ? Buffer.byteLength(String(Reflect.get(part, "thinking") ?? ""))
            : 0),
        0,
      )
    : 0;
  return handoffMessageBytes(message) + thinking + images * IMAGE_BLOCK_TOKENS * 4;
}

/**
 * Images a request may send for one message: inline blocks plus the image facts the media
 * loader can hydrate. An inline copy of a fact counts twice, so the estimate errs toward a
 * smaller view.
 */
function replayImageCount(message: AgentMessage, content: unknown): number {
  const inline = Array.isArray(content)
    ? content.filter((part) => part && typeof part === "object" && part.type === "image").length
    : 0;
  const media =
    message.role === "user"
      ? (readRuntimePromptMediaFacts(message) ?? readPersistedMediaFacts(message))
      : undefined;
  return (
    inline +
    (media?.filter((fact) => isImageMediaFact(fact) && fact.hydrationSuppressed !== true).length ??
      0)
  );
}

type ReplayTurn = {
  start: number;
  end: number;
  route?: string;
  /** Replies of more than one route answered in it (a fallback took over mid-turn). */
  mixed: boolean;
  bytes: number;
  /** Its request's replies as recorded; they decide its route, mixing and timing. */
  recorded?: RecordedRequest;
};

/**
 * Bounded read-only view of replayed history for a direct provider request after a model
 * switch, explicit or automatic fallback alike. A function of the transcript and the views it
 * records: the request that opens a route's run decides, and records the view it was served
 * (`record`); a later turn of that run rebuilds the same prefix only when that record exists,
 * and otherwise keeps the whole history its run has read (a run that began before views were
 * recorded, or that was served the whole history). The canonical transcript is never compacted.
 *
 * Turns start at a user message that follows a non-user row or was admitted separately; a
 * turn's route is its last model-written reply, and a turn without one inherits the previous
 * route. Route evidence is every recorded reply, the pending turn's included; packing units are
 * whole turns before the pending turn. A run is consecutive turns of one route; a turn where a
 * fallback took over from another route, or a pending turn holding another route's work, starts
 * a new run. The pending turn
 * (from `pendingStart`, the admitted turn's first row) is never selected from; every row
 * before it is history the cap bounds. The anchor is where this route's run began, or where its previous run
 * began when the turns it missed since fit the cap and its prompt cache was still alive
 * when this run's first request was sent (a warm return reuses its prefix; a cold one gets
 * the bounded view). The cache clock starts at that route's last request in its previous
 * run (an assistant timestamp marks its request start) and runs to `now` for a request not
 * yet answered, or to this run's first reply of the route on later turns, so they repeat
 * the decision. `cacheLifetimeMs` gives the lifetime; none, or a missing time, is cold.
 * History before the anchor that fits the cap is replayed whole; otherwise it becomes the
 * pointer plus `selectHandoff` over whole message groups, so tool pairs never split.
 *
 * With `idleReturn`, a request on the route that answered last opens a new run as a switch does
 * when that route's prompt cache has expired and its last prompt was large: replaying the whole
 * history would rewrite it at full price. Its replies record the view as `idle`, a recorded idle
 * view always opens a run, and such a run never extends back past its start, so the run's later
 * turns rebuild the same prefix from the record alone.
 */
export function selectSwitchView(params: {
  /** Sanitized replay history, oldest first; may end with the pending turn. */
  messages: readonly AgentMessage[];
  /**
   * First row of the admitted turn, or `messages.length` when it is not in history yet. Rows
   * before it are history, including user rows a dropped silent reply left adjacent.
   */
  pendingStart: number;
  /** `provider/model` of this request. */
  route: string;
  maxBytes: number;
  /** The configured active-transcript limit; a compaction summary over it cannot be kept. */
  transcriptMaxBytes?: number;
  /** Send time of this request when this route has not answered in the current run. */
  now: number;
  /** This route's prompt-cache lifetime as of the given history, or undefined for none. */
  cacheLifetimeMs: (history: readonly AgentMessage[]) => number | undefined;
  /** Read only when a view is produced. */
  pointer: () => Omit<HandoffPointer, "previousModel">;
  /** Transcript entry id of a message, for the pointer's lookup ids; read only for a view. */
  entryId: (message: AgentMessage) => string | undefined;
  /** The transcript `messages` was replayed from, before normalization dropped silent replies. */
  recorded?: readonly AgentMessage[];
  /** Size of one message as this consumer sends it; by default its replayed provider size. */
  messageBytes?: (message: AgentMessage) => number;
  /** A ready idle summary of the transcript up to `firstKeptEntryId`; read only for a view. */
  checkpoint?: () =>
    | { summary: string; firstKeptEntryId: string; tokensBefore: number }
    | undefined;
  /**
   * Lets a cold return of the route that answered last open a view. `cacheExpiresAt` is the
   * session's recorded cache expiry, which keep-warm prewarms extend past the last reply's.
   */
  idleReturn?: { minPromptTokens: number; cacheExpiresAt?: number };
}):
  | {
      messages: AgentMessage[];
      omitted: number;
      switched: boolean;
      /** The view opened a cold return of the same route rather than a switch. */
      idle?: true;
      /**
       * The view opens or continues this route's own idle run, not another model's history.
       * `startedAt` is the send time of the run's first row: from it on, the view holds every turn
       * whole.
       */
      idleRun?: { startedAt?: number };
      /** On a switch, what the request's replies record so the run's later turns keep the view. */
      record?: ContextHandoffRecord;
    }
  | undefined {
  const { messages, route, maxBytes } = params;
  const measure = params.messageBytes ?? replayMessageBytes;
  const lead = messages[0];
  const hasSummary = lead?.role === "compactionSummary";
  const first = hasSummary ? 1 : 0;
  // Replies a compaction kept predate it: they neither report the history now sent nor keep an
  // idle view open.
  const compactedAt = hasSummary ? new Date(lead.timestamp).getTime() : -Infinity;
  const isIdleRecord = (message: AgentMessage) =>
    message.role === "assistant" && message.timestamp > compactedAt && recordsIdleHandoff(message);
  const { pendingStart } = params;
  // Replay may keep a row that is no answer (a failed attempt's reasoning, even rewritten);
  // recorded replies and replayed rows count answers alike.
  const replayedAnswers = createSwitchAnswerPredicate(messages, params.recorded);
  // The history a cache lifetime is read from, back from a reply: the answers since the last
  // other route's answer or summary, which ends that read.
  const lifetimeHistory = ({
    source,
    answers,
    last,
  }: {
    source: readonly AgentMessage[];
    answers: (message: AgentMessage) => boolean;
    last: number;
  }) => {
    const rows: AgentMessage[] = [];
    for (let index = last; index >= 0; index--) {
      const message = source[index]!;
      if (message.role === "assistant" && !answers(message)) {
        continue;
      }
      rows.push(message);
      if (
        message.role === "compactionSummary" ||
        (message.role === "assistant" && `${message.provider}/${message.model}` !== route)
      ) {
        break;
      }
    }
    return rows.toReversed();
  };
  // This route answered last, with a large prompt, and its cache has expired since.
  const coldLargeReturn = () => {
    const { idleReturn } = params;
    if (
      !idleReturn ||
      (idleReturn.cacheExpiresAt !== undefined && params.now <= idleReturn.cacheExpiresAt)
    ) {
      return false;
    }
    // The model's last reply, before its tool results and OpenClaw's own delivery rows.
    const last = messages.findLastIndex(
      (message, index) => index < pendingStart && messageRoute(message) !== undefined,
    );
    const reply = messages[last];
    const results = messages
      .slice(last + 1, pendingStart)
      .filter((message) => message.role === "toolResult");
    // Only after a finished turn: a turn handed off to subagents resumes on their results. A
    // reply kept by a later compaction reports the prompt before it, not the history now sent.
    if (
      reply?.role !== "assistant" ||
      reply.timestamp <= compactedAt ||
      messageRoute(reply) !== route ||
      !(
        (reply.stopReason === "stop" && results.length === 0) ||
        (reply.stopReason === "toolUse" && endsTurnWithFinalSend(reply, results))
      )
    ) {
      return false;
    }
    // The final request's prompt, not the turn's billed total across its iterations.
    const promptTokens = deriveContextPromptTokens({ lastCallUsage: normalizeUsage(reply.usage) });
    if (
      promptTokens === undefined ||
      promptTokens < idleReturn.minPromptTokens ||
      !replayedAnswers(reply)
    ) {
      return false;
    }
    const lifetimeMs = params.cacheLifetimeMs(
      lifetimeHistory({ source: messages, answers: replayedAnswers, last }),
    );
    const expiresAt = Math.max(
      idleReturn.cacheExpiresAt ?? -Infinity,
      typeof reply.timestamp === "number" && lifetimeMs !== undefined
        ? reply.timestamp + lifetimeMs
        : -Infinity,
    );
    return Number.isFinite(expiresAt) && params.now > expiresAt;
  };
  // An earlier attempt at the admitted request decided already: its replies record the view.
  const pendingReplies = messages
    .slice(pendingStart)
    .filter((message) => messageRoute(message) === route && replayedAnswers(message));
  const pendingOpensIdle =
    params.idleReturn !== undefined &&
    (pendingReplies.length ? pendingReplies.some(isIdleRecord) : coldLargeReturn());
  // Skip measuring when no other route answered, the admitted turn's tool work included, and no
  // cold return opens or opened a run.
  if (
    !pendingOpensIdle &&
    !hasOtherRouteAnswer(messages, route, replayedAnswers, first) &&
    !messages.some(isIdleRecord) &&
    !params.recorded?.some(isIdleRecord)
  ) {
    return undefined;
  }
  // Rows between a tool call and its result (even a displaced one) never start a turn or a
  // handoff unit, so no cut separates them.
  const pairedSpan = new Int32Array(messages.length + 1);
  for (const frame of classifyToolUseResultPairing(messages)) {
    for (const { sourceResultIndex } of frame.occurrences) {
      if (sourceResultIndex !== undefined && sourceResultIndex > frame.startIndex) {
        pairedSpan[frame.startIndex + 1]! += 1;
        pairedSpan[sourceResultIndex + 1]! -= 1;
      }
    }
  }
  for (let index = 1; index < pairedSpan.length; index++) {
    pairedSpan[index]! += pairedSpan[index - 1]!;
  }
  const insidePair = (index: number) => pairedSpan[index]! > 0;
  const recorded = params.recorded ?? messages;
  const recordedAnswers = params.recorded
    ? createReplayAnswerPredicate(params.recorded)
    : replayedAnswers;
  const requests = params.recorded ? recordedRequests(params.recorded, recordedAnswers) : undefined;
  const turns: ReplayTurn[] = [];
  let answered: string | undefined;
  for (let index = first; index < pendingStart; index++) {
    const message = messages[index]!;
    // Steering recorded into a running turn continues it. Any other user row after a reply, or
    // one admitted separately from the user row before it (whose reply replay may have dropped),
    // opens a turn; segments of one admitted input stay together.
    const previous = messages[index - 1];
    const key = admissionKey(message);
    const opens =
      !turns.length ||
      (message.role === "user" &&
        (previous?.role !== "user" || (key !== undefined && key !== admissionKey(previous))) &&
        !isSteeredTurnInput(message) &&
        !isLateMedia(message) &&
        !insidePair(index));
    if (opens) {
      // A recorded request keeps the route, mixing and timing its replies had, silent ones
      // included; replayed rows never override them.
      const request = key === undefined ? undefined : requests?.get(key);
      turns.push({
        start: index,
        end: index,
        route: request?.route ?? turns.at(-1)?.route,
        mixed: request?.mixed ?? false,
        bytes: 0,
        recorded: request,
      });
      answered = undefined;
    }
    const turn = turns.at(-1)!;
    turn.end = index + 1;
    turn.bytes += measure(message);
    const replyRoute = messageRoute(message);
    if (replyRoute !== undefined && !turn.recorded && replayedAnswers(message)) {
      turn.mixed ||= answered !== undefined && answered !== replyRoute;
      answered = replyRoute;
      turn.route = replyRoute;
    }
  }
  const turnBytesBefore = new Float64Array(turns.length + 1);
  turns.forEach((turn, index) => {
    turnBytesBefore[index + 1] = turnBytesBefore[index]! + turn.bytes;
  });
  const bytesBetween = (from: number, to: number) => turnBytesBefore[to]! - turnBytesBefore[from]!;
  const turnReplies = (turn: ReplayTurn) =>
    turn.recorded?.replies.map((index) => recorded[index]!) ?? messages.slice(turn.start, turn.end);
  // A turn served an idle view begins a run of its route, as a switch would.
  const opensIdleRun = (turn: ReplayTurn) =>
    turnReplies(turn).some(
      (message) => messageRoute(message) === turn.route && isIdleRecord(message),
    );
  const runs: { start: number; end: number; route?: string }[] = [];
  turns.forEach((turn, index) => {
    const run = runs.at(-1);
    if (run && run.route === turn.route && !turn.mixed && !opensIdleRun(turn)) {
      run.end = index + 1;
    } else {
      runs.push({ start: index, end: index + 1, route: turn.route });
    }
  });
  // This route's first and last reply in a turn, from the recorded replies when there are any.
  const routeReplies = (turn: ReplayTurn) => {
    const source = turn.recorded ? recorded : messages;
    const answers = turn.recorded ? recordedAnswers : replayedAnswers;
    let firstReply = -1;
    let last = -1;
    const visit = (index: number) => {
      const message = source[index];
      if (message && messageRoute(message) === route && answers(message)) {
        firstReply = firstReply < 0 ? index : firstReply;
        last = index;
      }
    };
    if (turn.recorded) {
      turn.recorded.replies.forEach(visit);
    } else {
      for (let index = turn.start; index < turn.end; index++) {
        visit(index);
      }
    }
    return last < 0 ? undefined : { source, answers, first: firstReply, last };
  };
  const timestampIn = (source: readonly AgentMessage[], index: number) => {
    const value = Reflect.get(source[index]!, "timestamp");
    return typeof value === "number" ? value : undefined;
  };
  // The last reply's cache writes, read through the history up to it, set the lifetime.
  const cacheAliveAt = (run: { start: number; end: number }, startedAt: number | undefined) => {
    let replies: ReturnType<typeof routeReplies>;
    for (let index = run.end - 1; index >= run.start && !replies; index--) {
      replies = routeReplies(turns[index]!);
    }
    const endedAt = replies && timestampIn(replies.source, replies.last);
    const lifetimeMs = replies && params.cacheLifetimeMs(lifetimeHistory(replies));
    const gap =
      startedAt === undefined || endedAt === undefined || lifetimeMs === undefined
        ? Number.NaN
        : startedAt - endedAt;
    return Number.isFinite(gap) && gap >= 0 && gap <= lifetimeMs!;
  };
  const firstRequestAt = (start: number) => {
    if (start >= turns.length) {
      return params.now;
    }
    for (let index = start; index < turns.length; index++) {
      const replies = routeReplies(turns[index]!);
      if (replies) {
        return timestampIn(replies.source, replies.first);
      }
    }
    return undefined;
  };
  // Whether this route's replies in a run's first turn record a view. A run without one was
  // served the whole history, or began before views were recorded, and read it from the start.
  const servedView = (runIndex: number) =>
    turnReplies(turns[runs[runIndex]!.start]!).some(
      (message) => messageRoute(message) === route && recordsContextHandoff(message),
    );
  const servedIdleView = (runIndex: number) => {
    const run = runs[runIndex];
    return run !== undefined && run.route === route && opensIdleRun(turns[run.start]!);
  };
  // Each earlier run of this route still warm when the next one began, with little missed in
  // between, extends the history this route has read. An idle view began on a cold cache, so
  // nothing before it is extended into.
  const anchorOf = (runIndex: number, start: number): number => {
    let anchor = start;
    if (servedIdleView(runIndex)) {
      return anchor;
    }
    for (let index = runIndex - 1; index >= 0; index--) {
      const run = runs[index]!;
      if (run.route !== route) {
        continue;
      }
      if (bytesBetween(run.end, anchor) > maxBytes || !cacheAliveAt(run, firstRequestAt(anchor))) {
        break;
      }
      if (!servedView(index)) {
        return 0;
      }
      anchor = run.start;
      if (servedIdleView(index)) {
        break;
      }
    }
    return anchor;
  };
  // Another route's work in the admitted turn (a fallback back to this route) ends this route's
  // run, as a mixed turn does on later requests.
  const pendingForeign = hasOtherRouteAnswer(messages, route, replayedAnswers, pendingStart);
  const continuing = !pendingForeign && runs.at(-1)?.route === route;
  // A cold return opens a run of the same route, a switch one of another.
  const idle = continuing && pendingOpensIdle;
  const current = continuing && !idle ? runs.length - 1 : runs.length;
  const opened = current === runs.length;
  const switched = opened && !idle;
  // A later turn keeps a view only when its run's first turn recorded one.
  if (!opened && !servedView(current)) {
    return undefined;
  }
  const anchor = idle ? turns.length : anchorOf(current, runs[current]?.start ?? turns.length);
  const historyEnd = turns[anchor]?.start ?? pendingStart;
  if (anchor === 0 || maxBytes === Infinity) {
    return undefined;
  }
  const startsItem = (message: AgentMessage, index: number) =>
    (message.role === "assistant" ||
      (message.role === "user" && !isLateMedia(message)) ||
      (message.role === "custom" && !ATTACHED_CUSTOM_TYPES.has(message.customType))) &&
    !insidePair(index);
  const hasOlderToolWork = () => {
    let group = first;
    let toolGroup: number | undefined;
    for (let index = first; index < historyEnd; index++) {
      const message = messages[index]!;
      if (startsItem(message, index)) {
        group = index;
      }
      if (message.role === "toolResult") {
        if (toolGroup !== undefined && toolGroup !== group) {
          return true;
        }
        toolGroup = group;
      }
    }
    return false;
  };
  const historyBytes = bytesBetween(0, anchor) + (hasSummary ? measure(messages[0]!) : 0);
  if (
    historyBytes <= maxBytes &&
    (historyBytes <= OLDER_TOOL_WORK_VIEW_BYTES || !hasOlderToolWork())
  ) {
    return undefined;
  }
  // A ready idle summary is newer than any compaction summary at the start of the history.
  const { historyTool, ...pointerFacts } = params.pointer();
  const isAnswer = (message: AgentMessage, index: number, end: number) =>
    index < end && messageRoute(message) !== undefined && replayedAnswers(message);
  const lastAnswer = messages.findLast(
    (message, index) => index >= first && isAnswer(message, index, historyEnd),
  );
  const lastModel = lastAnswer && messageRoute(lastAnswer);
  const previousModel = lastModel === route ? undefined : lastModel;
  const timestamp = Reflect.get(messages[first] ?? {}, "timestamp");
  const pointerMessage = (text: string): AgentMessage => ({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: typeof timestamp === "number" ? timestamp : 0,
  });
  const select = (
    checkpoint: { summary: string; firstKeptEntryId: string; tokensBefore: number } | undefined,
  ) => {
    const kept = checkpoint
      ? messages.findIndex(
          (message, index) =>
            index >= first &&
            index < historyEnd &&
            message.role !== "toolResult" &&
            !insidePair(index) &&
            params.entryId(message) === checkpoint.firstKeptEntryId,
        )
      : -1;
    const sourceStart = kept >= 0 ? kept : first;
    // Whole groups: a user row with its late attachments and context, a reply with its tool
    // results, or a custom row; a group also runs on until every call in it has its result.
    const items: HandoffItem<AgentMessage[]>[] = [];
    let elided = false;
    for (let index = sourceStart; index < historyEnd; index++) {
      const message = messages[index]!;
      const group = items.at(-1);
      const id = params.entryId(message);
      const elidedResult = stubHandoffToolResult(message, id, historyTool);
      elided ||= elidedResult !== message;
      const stubbed = withoutContextUsage(elidedResult);
      const joinsLeading = group?.role === LEADING_ITEM_ROLE && message.role !== "assistant";
      const joinsUser = group?.role === "user" && isOpenClawRuntimeContextCustomMessage(message);
      if (group && (joinsLeading || joinsUser || !startsItem(message, index))) {
        if (joinsLeading && message.role === "user") {
          group.role = "user";
        }
        group.value.push(stubbed);
        group.bytes += measure(stubbed);
        group.count = (group.count ?? 1) + 1;
        group.ids = id ? [...(group.ids ?? []), id] : group.ids;
        if (message.role === "toolResult") {
          group.toolWork = true;
        }
        continue;
      }
      items.push({
        value: [stubbed],
        // A quoted scheduler notice or leading context travels with the user row after it.
        role:
          isSchedulerNoticeContextMessage(message) || isOpenClawRuntimeContextCustomMessage(message)
            ? LEADING_ITEM_ROLE
            : message.role,
        bytes: measure(stubbed),
        ids: id ? [id] : [],
        ...(message.role === "toolResult" ? { toolWork: true as const } : {}),
      });
    }
    const replacing = checkpoint !== undefined && sourceStart > first;
    const summaryMessage: AgentMessage | undefined = replacing
      ? {
          role: "compactionSummary",
          summary: checkpoint.summary,
          tokensBefore: checkpoint.tokensBefore,
          timestamp: typeof timestamp === "number" ? timestamp : 0,
        }
      : hasSummary
        ? messages[0]!
        : undefined;
    const summary = summaryMessage && {
      value: [summaryMessage],
      role: "compactionSummary",
      bytes: measure(summaryMessage),
    };
    const selection = selectHandoff({
      items,
      summary,
      pinSummaryWithin: replacing ? undefined : (params.transcriptMaxBytes ?? Infinity),
      maxBytes,
      pointer: { ...pointerFacts, historyTool, elided, previousModel },
    });
    // A checkpoint that cannot be packed would drop both the history it covers and itself.
    return replacing && !selection.values.some((value) => value.includes(summaryMessage!))
      ? undefined
      : selection;
  };
  // The prompt the view replaced: the latest reply before this route's first of the request.
  const firstOwn = pendingReplies[0];
  const end = firstOwn ? messages.indexOf(firstOwn) : messages.length;
  const before = messages.findLast((message, index) => isAnswer(message, index, end));
  const promptTokensBefore =
    before?.role === "assistant" && before.timestamp > compactedAt
      ? deriveContextPromptTokens({ lastCallUsage: normalizeUsage(before.usage) })
      : undefined;
  const checkpoint = params.checkpoint?.();
  const selection = (checkpoint && select(checkpoint)) ?? select(undefined)!;
  // Nothing records which prefix an earlier reply's usage measured (a held summary can be gone
  // since), so earlier replies' copies drop it and the request is priced from what it sends.
  const viewMessages = [
    ...(selection.pointer ? [pointerMessage(selection.pointer)] : []),
    ...selection.values.flat(),
    ...messages.slice(historyEnd, pendingStart).map(withoutContextUsage),
    ...messages.slice(pendingStart),
  ];
  // A cold return that would open an idle view decides against what it replays without one: the
  // whole history, or the open view and the turns since. The view is rebuilt under the same cap, so
  // after one view a new one saves only the growth since; unless it cuts the replayed history by at
  // least 15%, the request replays it, and the next cold return weighs the larger growth again.
  if (idle && !pendingReplies.length) {
    const replay = selectSwitchView({ ...params, idleReturn: undefined });
    const sentHistoryBytes = (sent: readonly AgentMessage[]) =>
      sent
        .slice(0, sent.length - (messages.length - pendingStart))
        .reduce((sum, message) => sum + measure(message), 0);
    if (
      sentHistoryBytes(viewMessages) * 100 >
      sentHistoryBytes(replay?.messages ?? messages) * 85
    ) {
      return replay;
    }
  }
  // The first row of this route's own idle run, which the view holds whole from there on.
  const idleRunStart = idle
    ? pendingStart
    : !opened && servedIdleView(current)
      ? turns[runs[current]!.start]!.start
      : undefined;
  return {
    messages: viewMessages,
    omitted: selection.omitted,
    switched,
    ...(idle ? { idle: true as const } : {}),
    ...(idleRunStart !== undefined
      ? {
          idleRun: {
            startedAt: messages[idleRunStart] ? timestampIn(messages, idleRunStart) : undefined,
          },
        }
      : {}),
    ...(opened
      ? {
          record: {
            ...(previousModel ? { previousModel } : {}),
            omitted: selection.omitted,
            ...(idle ? { idle: true as const } : {}),
            ...(promptTokensBefore !== undefined && { promptTokensBefore }),
          },
        }
      : {}),
  };
}

/**
 * The history a native harness seeds after a switch or fallback into `route`: what a fresh native
 * session gets, or the rows a resumed one missed. `messages` excludes the admitted turn. Undefined
 * when `selectSwitchView` makes no view (no other route answered, a history that fits, or a run of
 * this route that was served the whole history); the harness then keeps its ordinary seed. A
 * native seed carries no warm provider prefix of its own, so earlier runs of this route count as
 * cold. The harness stamps `record` on the replies of the request it seeds, so the run's later
 * seeds keep the view. A consumer that sends messages in another form sets `messageBytes`; the
 * result then fits `maxBytes` as that form, except a compaction summary the selector pins.
 */
export function selectNativeSwitchHistory(params: {
  messages: readonly AgentMessage[];
  route: string;
  sessionKey: string;
  historyTool: boolean;
  searchTool?: boolean;
  contextTokens?: number;
  config?: OpenClawConfig;
  /**
   * The consumer's remaining history allowance. A view that cannot fit it, such as a recorded
   * view whose later turns outgrew it, yields undefined so the consumer keeps its own bounded seed.
   */
  maxBytes?: number;
  /** Size of one message as this consumer sends it, separators included. */
  messageBytes?: (message: AgentMessage) => number;
}): { messages: AgentMessage[]; maxBytes: number; record?: ContextHandoffRecord } | undefined {
  const transcriptMaxBytes = resolveMaxActiveTranscriptBytes(params.config);
  const cap = Math.min(
    resolveHandoffMaxBytes({
      contextTokens: params.contextTokens,
      config: params.config,
      maxActiveTranscriptBytes: transcriptMaxBytes,
    }),
    params.maxBytes ?? Number.POSITIVE_INFINITY,
  );
  const { messageBytes } = params;
  const measure = messageBytes ?? (params.maxBytes === undefined ? undefined : replayMessageBytes);
  let kept = Infinity;
  for (let maxBytes = cap; ;) {
    const view = selectSwitchView({
      messages: params.messages,
      pendingStart: params.messages.length,
      route: params.route,
      maxBytes,
      transcriptMaxBytes,
      now: Date.now(),
      cacheLifetimeMs: () => undefined,
      pointer: () => ({
        sessionKey: params.sessionKey,
        historyTool: params.historyTool,
        searchTool: params.searchTool,
      }),
      entryId: () => undefined,
      ...(messageBytes ? { messageBytes } : {}),
    });
    if (!view) {
      return undefined;
    }
    // The pointer is reserved as text; in the consumer's form it can be a little larger. Stop
    // once shrinking keeps no fewer messages (a pinned summary or a recorded view's later turns
    // are kept whole).
    const over = measure
      ? view.messages.reduce((sum, message) => sum + measure(message), 0) - cap
      : 0;
    if (over > 0 && view.messages.length >= kept && params.maxBytes !== undefined) {
      return undefined;
    }
    if (over <= 0 || view.messages.length >= kept) {
      return {
        messages: view.messages,
        maxBytes: cap,
        ...(view.record && { record: view.record }),
      };
    }
    kept = view.messages.length;
    maxBytes -= over;
  }
}
