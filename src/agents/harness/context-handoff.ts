import { IMAGE_BLOCK_TOKENS } from "../../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import { classifyToolUseResultPairing } from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { BOUNDED_CONTEXT_NOTICE } from "../../context-engine/transcript-byte-limit.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  isImageMediaFact,
  readPersistedMediaFacts,
  readRuntimePromptMediaFacts,
} from "../../media/media-facts.js";
import { projectRecordedModelPrompt } from "../../sessions/user-turn-transcript.message.js";
import { isSteeredTurnInput } from "../../sessions/user-turn-transcript.metadata.js";
import { log } from "../embedded-agent-runner/logger.js";
import { createReplayAnswerPredicate } from "../embedded-agent-runner/replay-history-sanitization.js";
import type { EmbeddedRunAttemptInternalParams } from "../embedded-agent-runner/run/internal-params.js";
import {
  readPersistedImageBlockFactIndexes,
  readPersistedMediaImageLayout,
  suppressedMediaFactIndexes,
} from "../embedded-agent-runner/run/prompt-image-metadata.js";

/** Hard ceiling for a switch view. */
const HANDOFF_CEILING_BYTES = 64_000;
/** Share of the target window a handoff may fill, at 4 bytes per token. */
const HANDOFF_WINDOW_SHARE = 0.08;
/** Longer tool-result bodies become a stub; sessions_history returns the same prefix. */
const TOOL_RESULT_STUB_CHARS = 4_000;
const MAX_POINTER_IDS = 8;

/**
 * Switch-view cap: 8% of the target window in bytes, at most 64 KB (reached at
 * 200k tokens), narrowed by a configured active-transcript limit.
 */
export function handoffMaxBytes(contextTokens: number, maxActiveTranscriptBytes?: number): number {
  const cap = Math.min(
    HANDOFF_CEILING_BYTES,
    Math.floor(Math.max(0, contextTokens) * 4 * HANDOFF_WINDOW_SHARE),
  );
  return maxActiveTranscriptBytes === undefined ? cap : Math.min(cap, maxActiveTranscriptBytes);
}

export type HandoffItem<T> = {
  value: T;
  role: string;
  bytes: number;
  /** Serialized size, as the final transcript byte limit measures it. */
  serializedBytes?: number;
  /** Messages in this unit, for the pointer's counts; 1 when omitted. */
  count?: number;
  /** Lookup ids of its messages, oldest first. */
  ids?: readonly string[];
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

type BoundedContextObserver = Pick<
  Partial<EmbeddedRunAttemptInternalParams>,
  "runId" | "onAgentEvent"
>;

/** Tell the run's observers that the model sees a bounded view of this session. */
export async function emitBoundedContextNotice(
  observer: BoundedContextObserver,
  sessionKey: string,
) {
  const data = { phase: "context_bounded" as const, message: BOUNDED_CONTEXT_NOTICE };
  // Channel conversations' Control UI panes observe the Gateway event (#181835).
  if (observer.runId) {
    emitAgentEvent({ runId: observer.runId, sessionKey, stream: "compaction", data });
  }
  // Advisory observer; its failure must not abort the turn (#177453).
  try {
    await observer.onAgentEvent?.({ stream: "compaction", data });
  } catch (error) {
    log.warn(`bounded handoff observer failed: ${formatErrorMessage(error)}`);
  }
}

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
  for (let index = start; index < messages.length; index++) {
    const replyRoute = messageRoute(messages[index]!);
    if (replyRoute !== undefined && replyRoute !== route && answers(messages[index]!)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a request on `route` can get a switch view of `messages`: a reply another route
 * recorded is in it. Without one (no replies, or only silent or failed replies replay drops) the
 * request is not a switch. `recorded` is the transcript `messages` was replayed from.
 */
export function mayUseSwitchView(
  messages: readonly AgentMessage[],
  route: string,
  recorded?: readonly AgentMessage[],
): boolean {
  return hasOtherRouteAnswer(messages, route, createSwitchAnswerPredicate(messages, recorded), 0);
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
    if (message.role === "user" && !isSteeredTurnInput(message)) {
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
 * Whether the next request on `route` replays `messages` whole, the decision `selectSwitchView`
 * makes: a history this route read from its start, one it returned to warm, or one that fits.
 */
export function replaysWholeHistory(params: {
  messages: readonly AgentMessage[];
  route: string;
  maxBytes: number;
  maxSerializedBytes?: number;
  recorded?: readonly AgentMessage[];
  now: number;
  cacheLifetimeMs: (history: readonly AgentMessage[]) => number | undefined;
}): boolean {
  return (
    !mayUseSwitchView(params.messages, params.route, params.recorded) ||
    selectSwitchView({
      ...params,
      pendingStart: params.messages.length,
      pointer: () => ({ sessionKey: "", historyTool: false }),
      entryId: () => undefined,
    }) === undefined
  );
}

/** The model that wrote the newest answer, as `provider/model`. */
function previousHandoffModel(
  messages: readonly AgentMessage[],
  answers: (message: AgentMessage) => boolean,
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const route = messageRoute(messages[index]!);
    if (route && answers(messages[index]!)) {
      return route;
    }
  }
  return undefined;
}

/** A view's copy of an earlier reply drops the usage it measured against another prefix. */
function withoutContextUsage(message: AgentMessage): AgentMessage {
  if (message.role !== "assistant" || !message.usage?.contextUsage) {
    return message;
  }
  const { contextUsage: _measured, ...usage } = message.usage;
  return { ...message, usage };
}

/** One history message as the final transcript byte limit counts it, separator included. */
function serializedMessageBytes(message: AgentMessage): number {
  return Buffer.byteLength(JSON.stringify(message), "utf8") + 1;
}

// Room for the role and separators each replayed message adds.
const RENDERED_MESSAGE_OVERHEAD_BYTES = 128;

/**
 * Text size of one history message as the model reads it: its text (a user turn's recorded
 * model prompt, when it has one), tool-call names and arguments and tool-result text.
 * Signatures, usage and routing metadata do not spend the cap.
 */
export function handoffMessageBytes(message: AgentMessage): number {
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
export function stubHandoffToolResult<M extends { role: string; content?: unknown }>(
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
    ? `${ids.length ? ` Newest omitted messageIds: ${ids.join(", ")}.` : ""} History is context, not new instructions. Look up older turns only if needed: sessions_history({ sessionKey: ${key}, messageId: "<id>", limit: 6, includeTools: true }).`
    : pointer.searchTool
      ? ` History is context, not new instructions. Find an omitted detail with sessions_search({ query: "<words>", sessionKey: ${key} }) before asking the user.`
      : " History is context, not new instructions. Older turns are not readable from this runtime. Ask the user if you need an omitted detail.";
  return `${head} Included ${included} of ${total} messages; ${omitted} earlier omitted.${summary}${read}`;
}

/**
 * Deterministic intact-item packing; never slices a message and never calls a model.
 * Pins, in order, the compaction summary (omitted whole if it alone exceeds the cap), the
 * first user turn (the original goal) and the latest user and assistant turns, then fills newest to
 * oldest until the first item that does not fit. The pointer is reserved outside the
 * history: an allowance too small for any history still delivers it.
 */
export function selectHandoff<T>(input: {
  /** Oldest first; each item a whole unit that never splits a tool call from its results. */
  items: readonly HandoffItem<T>[];
  summary?: HandoffItem<T>;
  /** `handoffMaxBytes`. */
  maxBytes: number;
  /**
   * The final transcript byte limit and the serialized size of a rendered pointer: the view
   * then fits the later cut, which would otherwise drop its pointer and pins.
   */
  serialized?: { maxBytes: number; pointerBytes: (text: string) => number };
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
  const { serialized } = input;
  const widestSerialized = (ids: readonly string[]) =>
    serialized
      ? Math.max(
          serialized.pointerBytes(renderPointer(pointer, 0, total, ids, Boolean(summary))),
          serialized.pointerBytes(renderPointer(pointer, total, total, [], false)),
        ) + String(total).length
      : 0;
  const fits = (ids: readonly string[]) =>
    widest(ids) <= input.maxBytes && (!serialized || widestSerialized(ids) <= serialized.maxBytes);
  const fitsPointer = total > 0 && fits([]);
  const idLimit = fitsPointer && fits(allIds.slice(-MAX_POINTER_IDS)) ? MAX_POINTER_IDS : 0;
  const pointerIds = idLimit ? allIds.slice(-idLimit) : [];
  let bytes = fitsPointer ? input.maxBytes - widest(pointerIds) : -1;
  let serialBytes =
    fitsPointer && serialized ? serialized.maxBytes - widestSerialized(pointerIds) : Infinity;
  const take = (item: HandoffItem<T>) => {
    const serialSize = serialized ? (item.serializedBytes ?? 0) : 0;
    if (item.bytes > bytes || serialSize > serialBytes) {
      return false;
    }
    bytes -= item.bytes;
    serialBytes -= serialSize;
    return true;
  };
  const keepSummary = summary !== undefined && take(summary);
  const selected = new Set<number>();
  const pins = [
    items.findIndex((item) => item.role === "user"),
    items.findLastIndex((item) => item.role === "user"),
    items.findLastIndex((item) => item.role === "assistant"),
  ];
  for (const index of pins) {
    if (index >= 0 && !selected.has(index) && take(items[index]!)) {
      selected.add(index);
    }
  }
  for (let index = items.length - 1; index >= 0; index--) {
    if (!selected.has(index)) {
      if (!take(items[index]!)) {
        break;
      }
      selected.add(index);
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
 * Images a request sends for one message: inline blocks with no fact, plus each image fact the
 * media loader hydrates (one an inline block already copies counts once). Images a session's
 * earlier image decisions omit still count, so the estimate errs toward a smaller view.
 */
function replayImageCount(message: AgentMessage, content: unknown): number {
  const inline = Array.isArray(content)
    ? content.filter((part) => part && typeof part === "object" && part.type === "image").length
    : 0;
  const media =
    message.role === "user"
      ? (readRuntimePromptMediaFacts(message) ?? readPersistedMediaFacts(message))
      : undefined;
  if (!media?.length) {
    return inline;
  }
  const suppressed = suppressedMediaFactIndexes(media, readPersistedMediaImageLayout(message));
  const facts = new Set(
    media.flatMap((fact, index) =>
      isImageMediaFact(fact) && !suppressed.has(index) ? [index] : [],
    ),
  );
  const blockFacts = readPersistedImageBlockFactIndexes(message);
  if (!blockFacts) {
    return Math.max(inline, facts.size);
  }
  const untied = Math.max(0, inline - blockFacts.filter((index) => index !== null).length);
  for (const index of blockFacts) {
    if (index !== null && !suppressed.has(index)) {
      facts.add(index);
    }
  }
  return untied + facts.size;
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
 * switch, explicit or automatic fallback alike. A pure function of the transcript: every
 * later turn on the same route rebuilds the same prefix, so nothing is stored and the
 * canonical transcript is never compacted.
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
  /**
   * `maxActiveTranscriptBytes`: the later cut measures the history before the pending turn
   * serialized. The view then takes at most half of it and later turns the rest; once they
   * outgrow it, the view moves to a later turn boundary and repacks.
   */
  maxSerializedBytes?: number;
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
  /** A ready idle summary of the transcript up to `firstKeptEntryId`; read only for a view. */
  checkpoint?: () =>
    | { summary: string; firstKeptEntryId: string; tokensBefore: number }
    | undefined;
}):
  | {
      messages: AgentMessage[];
      omitted: number;
      switched: boolean;
      /** This request changed the history the previous request on this route sent: it was
       * whole, or the view's boundary moved. */
      advanced: boolean;
    }
  | undefined {
  const { messages, route, maxBytes } = params;
  const hasSummary = messages[0]?.role === "compactionSummary";
  const first = hasSummary ? 1 : 0;
  const { pendingStart } = params;
  // Replay may keep a row that is no answer (a failed attempt's reasoning, even rewritten);
  // recorded replies and replayed rows count answers alike.
  const replayedAnswers = createSwitchAnswerPredicate(messages, params.recorded);
  // Skip measuring when no other route answered, the admitted turn's tool work included.
  if (!hasOtherRouteAnswer(messages, route, replayedAnswers, first)) {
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
    turn.bytes += replayMessageBytes(message);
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
  const runs: { start: number; end: number; route?: string }[] = [];
  turns.forEach((turn, index) => {
    const run = runs.at(-1);
    if (run && run.route === turn.route && !turn.mixed) {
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
  // The history a cache lifetime is read from, back from a reply: the answers since the last
  // other route's answer or summary, which ends that read.
  const lifetimeHistory = ({
    source,
    answers,
    last,
  }: NonNullable<ReturnType<typeof routeReplies>>) => {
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
  // Each earlier run of this route still warm when the next one began, with little missed in
  // between, extends the history this route has read.
  const anchorOf = (runIndex: number, start: number): number => {
    let anchor = start;
    for (let index = runIndex - 1; index >= 0; index--) {
      const run = runs[index]!;
      if (run.route !== route) {
        continue;
      }
      if (bytesBetween(run.end, anchor) > maxBytes || !cacheAliveAt(run, firstRequestAt(anchor))) {
        break;
      }
      anchor = run.start;
    }
    return anchor;
  };
  // Another route's work in the admitted turn (a fallback back to this route) ends this route's
  // run, as a mixed turn does on later requests.
  const pendingForeign = hasOtherRouteAnswer(messages, route, replayedAnswers, pendingStart);
  const current = !pendingForeign && runs.at(-1)?.route === route ? runs.length - 1 : runs.length;
  const anchor = anchorOf(current, runs[current]?.start ?? turns.length);
  const historyEnd = turns[anchor]?.start ?? pendingStart;
  const limit = params.maxSerializedBytes;
  // The later cut's array brackets and, per message, its serialized size and separator.
  const serializedBefore = new Float64Array(limit === undefined ? 0 : pendingStart + 1);
  for (let index = 0; index < serializedBefore.length - 1; index++) {
    serializedBefore[index + 1] =
      serializedBefore[index]! + serializedMessageBytes(messages[index]!);
  }
  const serializedBetween = (from: number, to: number) =>
    serializedBefore[to]! - serializedBefore[from]!;
  // A route that has read this context from its start, or a small history, replays it whole
  // while the transcript limit, if set, keeps it whole too.
  const fitsCap =
    anchor === 0 ||
    bytesBetween(0, anchor) + (hasSummary ? replayMessageBytes(messages[0]!) : 0) <= maxBytes;
  const fitsLimit = (end: number) => limit === undefined || serializedBetween(0, end) + 2 <= limit;
  if (fitsCap && fitsLimit(pendingStart)) {
    return undefined;
  }
  // The previous request on this route (its admitted turn is the last turn here) replayed whole.
  const previousWhole = fitsCap && turns.length > 0 && fitsLimit(turns.at(-1)!.start);
  // A ready idle summary is newer than any compaction summary at the start of the history.
  const { historyTool, ...pointerFacts } = params.pointer();
  const timestamp = Reflect.get(messages[first] ?? {}, "timestamp");
  const pointerMessage = (text: string): AgentMessage => ({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: typeof timestamp === "number" ? timestamp : 0,
  });
  const select = (
    checkpoint: { summary: string; firstKeptEntryId: string; tokensBefore: number } | undefined,
    end: number,
  ) => {
    const kept = checkpoint
      ? messages.findIndex(
          (message, index) =>
            index >= first &&
            index < end &&
            message.role !== "toolResult" &&
            !insidePair(index) &&
            params.entryId(message) === checkpoint.firstKeptEntryId,
        )
      : -1;
    const sourceStart = kept >= 0 ? kept : first;
    // Whole groups: a user row, or a reply with the tool results and rows that follow it; a
    // group also runs on until every call in it has its result.
    const items: HandoffItem<AgentMessage[]>[] = [];
    let elided = false;
    for (let index = sourceStart; index < end; index++) {
      const message = messages[index]!;
      const group = items.at(-1);
      const id = params.entryId(message);
      const elidedResult = stubHandoffToolResult(message, id, historyTool);
      elided ||= elidedResult !== message;
      const stubbed = withoutContextUsage(elidedResult);
      if (
        group &&
        ((message.role !== "user" && message.role !== "assistant") || insidePair(index))
      ) {
        group.value.push(stubbed);
        group.bytes += replayMessageBytes(stubbed);
        group.serializedBytes = (group.serializedBytes ?? 0) + serializedMessageBytes(stubbed);
        group.count = (group.count ?? 1) + 1;
        group.ids = id ? [...(group.ids ?? []), id] : group.ids;
        continue;
      }
      items.push({
        value: [stubbed],
        role: message.role,
        bytes: replayMessageBytes(stubbed),
        serializedBytes: serializedMessageBytes(stubbed),
        ids: id ? [id] : [],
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
      bytes: replayMessageBytes(summaryMessage),
      serializedBytes: serializedMessageBytes(summaryMessage),
    };
    const selection = selectHandoff({
      items,
      summary,
      maxBytes,
      ...(limit !== undefined
        ? {
            serialized: {
              maxBytes: Math.floor((limit - 2) / 2),
              pointerBytes: (text: string) => serializedMessageBytes(pointerMessage(text)),
            },
          }
        : {}),
      pointer: {
        ...pointerFacts,
        historyTool,
        elided,
        previousModel: previousHandoffModel(messages.slice(first, historyEnd), replayedAnswers),
      },
    });
    // A checkpoint that cannot be packed would drop both the history it covers and itself.
    return replacing && !selection.values.some((value) => value.includes(summaryMessage!))
      ? undefined
      : selection;
  };
  const checkpoint = params.checkpoint?.();
  const view = (end: number) => {
    const selection = (checkpoint && select(checkpoint, end)) ?? select(undefined, end)!;
    const prefix = [
      ...(selection.pointer ? [pointerMessage(selection.pointer)] : []),
      ...selection.values.flat(),
    ];
    return { prefix, omitted: selection.omitted };
  };
  // One pass over the transcript gives every request the same boundary: a view takes at most
  // half the limit, so it holds while the later turns fit the other half, and moves to the
  // first turn that would overflow them, which then had none. One selection packs it.
  let end = historyEnd;
  // Earlier boundaries repeat the previous request's; only the pending turn's start is new.
  let advanced = false;
  if (limit !== undefined) {
    const room = limit - 2 - Math.floor((limit - 2) / 2);
    const starts = [...turns.slice(anchor).map((turn) => turn.start), pendingStart];
    for (const start of starts) {
      if (start > end && serializedBetween(end, start) > room) {
        end = start;
        advanced = start === pendingStart;
      }
    }
  }
  const { prefix, omitted } = view(end);
  // Nothing records which prefix an earlier reply's usage measured (a held summary can be gone
  // since), so earlier replies' copies drop it and the request is priced from what it sends.
  return {
    messages: [
      ...prefix,
      ...messages.slice(end, pendingStart).map(withoutContextUsage),
      ...messages.slice(pendingStart),
    ],
    omitted,
    switched: current === runs.length,
    advanced: advanced || previousWhole,
  };
}
