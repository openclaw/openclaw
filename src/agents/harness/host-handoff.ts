import { floorPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { IMAGE_BLOCK_TOKENS } from "../../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import type { CompactionDetails } from "../../../packages/agent-core/src/harness/compaction/compaction-details.js";
import {
  iterateSessionContextEntries,
  projectSessionContextMessage,
} from "../../../packages/agent-core/src/harness/session/session.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import {
  BOUNDED_CONTEXT_NOTICE,
  resolveMaxActiveTranscriptBytes,
} from "../../context-engine/transcript-byte-limit.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { log } from "../embedded-agent-runner/logger.js";
import { isModelSwitchTurn } from "../embedded-agent-runner/replay-session-state.js";
import type { EmbeddedRunAttemptInternalParams } from "../embedded-agent-runner/run/internal-params.js";
import { readSessionManagerContextAsync } from "../sessions/session-manager-incognito.js";
import type { SessionManager } from "../sessions/session-manager.js";
import {
  handoffMaxBytes,
  handoffMessageBytes,
  previousHandoffModel,
  readModelSwitchHandoffTarget,
  renderHandoffText,
  selectHandoff,
  stubHandoffToolResult,
  type HandoffItem,
} from "./context-handoff.js";
import type {
  AgentHarnessContextMedia,
  AgentHarnessContextMediaRequest,
  AgentHarnessHostCapabilities,
} from "./host-capability-types.js";

function combineSignals(first?: AbortSignal, second?: AbortSignal) {
  return first && second ? AbortSignal.any([first, second]) : (first ?? second);
}

type BoundedContextObserver = Pick<
  Partial<EmbeddedRunAttemptInternalParams>,
  "runId" | "onAgentEvent"
>;

/** Tell the run's observers that the model sees a bounded view of this session. */
async function emitBoundedContextNotice(observer: BoundedContextObserver, sessionKey: string) {
  const data = { phase: "context_bounded" as const, message: BOUNDED_CONTEXT_NOTICE };
  // Host-prepared notices bypass the native projector that publishes run events
  // (#181835), so channel conversations' Control UI panes still see the warning.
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

/**
 * Host seed for a native thread (Codex): the whole selection for a fresh thread, or only
 * the turns after `historyCoveredThrough` for a resumed one. Checks authority once at
 * start, then selects deterministically; it never runs an LLM compaction.
 */
export function bindHandoff(
  input: Partial<EmbeddedRunAttemptInternalParams>,
  assertActive: () => void,
  withSource: <T>(run: () => Promise<T>, signal?: AbortSignal) => Promise<T>,
  hostSignal?: AbortSignal,
  media?: { capabilities: Pick<AgentHarnessHostCapabilities, "prepareContextMedia"> },
): Pick<AgentHarnessHostCapabilities, "prepareBoundedSeed" | "prepareContextMedia"> | undefined {
  const { config, workspaceDir, contextEngine } = input;
  const target = input.preparedSessionTarget?.target ?? input.sessionTarget;
  const { agentId, sessionId, sessionKey, storePath } = target ?? {};
  if (
    !target ||
    !agentId ||
    !sessionId ||
    !sessionKey ||
    !storePath ||
    !workspaceDir ||
    (contextEngine && contextEngine.info.id !== "legacy")
  ) {
    return undefined;
  }
  const hostTokens = floorPositiveFiniteNumber(input.contextTokenBudget) || DEFAULT_CONTEXT_TOKENS;
  // The handoff has its own cap; a configured active-transcript limit only narrows it.
  const maxActiveBytes = handoffMaxBytes(hostTokens, resolveMaxActiveTranscriptBytes(config));
  const sessionTarget = { ...target, agentId, sessionId, sessionKey, storePath };
  const attemptSignal = combineSignals(hostSignal, input.abortSignal);
  const prepareMedia = media?.capabilities.prepareContextMedia;
  const preparedMedia = new WeakMap<AgentMessage, AgentHarnessContextMedia>();
  const assertStart = (callerSignal?: AbortSignal) => {
    const signal = combineSignals(callerSignal, attemptSignal);
    signal?.throwIfAborted();
    assertActive();
    input.preparedSessionTarget?.assertCurrent();
    return signal;
  };

  const prepare: NonNullable<AgentHarnessHostCapabilities["prepareBoundedSeed"]> = async (
    request,
  ) => {
    const signal = assertStart(request.signal);
    request.assertCurrent();
    const requested = floorPositiveFiniteNumber(request.tokenBudget);
    // The active exchange must fit the real delivery allowance; only discardable history
    // takes the fixed handoff cap.
    const allowanceBytes = Math.min(requested || hostTokens, hostTokens) * 4;
    const coveredThrough = request.historyCoveredThrough
      ? Date.parse(request.historyCoveredThrough)
      : undefined;
    const resumed = coveredThrough !== undefined;
    const recorder = input.userTurnTranscriptRecorder;
    const admittedKey =
      recorder?.getAdmissionReceipt()?.idempotencyKey ?? recorder?.message?.idempotencyKey;
    const refresh = input.pluginRuntimeRefreshMessages;
    // A resumed thread already holds its own exchange; it receives only missed history.
    const handoff =
      !resumed && (refresh || input.continuation)
        ? [...(refresh ?? []), ...(input.continuation?.messages ?? [])]
        : undefined;
    const { history, facts } = await readSessionManagerContextAsync(
      sessionTarget,
      (items, _header, seed) => {
        if (!seed) {
          throw new Error("Native seed read did not return its selection facts");
        }
        return { history: Array.from(items), facts: seed };
      },
      {
        signal,
        seed: {
          maxBytes: maxActiveBytes,
          admittedKey,
          beforeAdmittedUser: Boolean(handoff),
          ...(resumed ? { after: Number.isFinite(coveredThrough) ? coveredThrough : 0 } : {}),
        },
      },
    );
    const isAdmitted = (message: AgentMessage) =>
      message.role === "user" &&
      Boolean(admittedKey) &&
      Reflect.get(message, "idempotencyKey") === admittedKey;
    // A refreshed native thread receives the admitted user as part of the active exchange.
    const active = handoff
      ? [
          ...(refresh && facts.admittedUser && !handoff.some(isAdmitted)
            ? [facts.admittedUser]
            : []),
          ...handoff,
        ]
      : [];
    const extraBytes = new Map<AgentMessage, number>();
    if (prepareMedia) {
      for (const message of [...history, ...active]) {
        if (message.role === "user" || message.role === "assistant") {
          const prepared = await prepareMedia({ message, maxChars: allowanceBytes });
          preparedMedia.set(message, prepared);
          // Charge restored images at their encoded size, as Codex delivery measures them.
          extraBytes.set(
            message,
            Buffer.byteLength(prepared.text ?? "") +
              (prepared.text ? 2 : 0) +
              prepared.images.reduce(
                (bytes, image) =>
                  bytes +
                  Math.max(IMAGE_BLOCK_TOKENS * 4, Buffer.byteLength(JSON.stringify(image))),
                0,
              ),
          );
        }
      }
    }
    const ids = new Map(history.map((message, index) => [message, facts.messageIds[index]]));
    const item = (message: AgentMessage): HandoffItem<AgentMessage> => ({
      value: message,
      role: message.role,
      bytes: handoffMessageBytes(message) + (extraBytes.get(message) ?? 0),
      id: ids.get(message),
    });
    const activeBytes = active.reduce((sum, message) => sum + item(message).bytes, 0);
    if (activeBytes > allowanceBytes) {
      throw new Error("Active native continuation exceeds the history delivery allowance");
    }
    const summary = resumed
      ? undefined
      : (facts.summary ?? history.findLast((message) => message.role === "compactionSummary"));
    const selection = selectHandoff({
      items: history.filter((message) => message !== summary).map(item),
      summary: summary && item(summary),
      maxBytes: Math.min(maxActiveBytes, allowanceBytes - activeBytes),
      pointer: {
        sessionKey,
        previousModel: previousHandoffModel(history),
        historyTool: request.historyToolAvailable === true,
        resumed,
      },
      priorOmitted: facts.omittedCount,
      priorOmittedIds: facts.omittedIds,
      pointerBytes: (content) =>
        Buffer.byteLength(JSON.stringify({ role: "user", content, timestamp: 0 })) + 1,
    });
    if (!selection.values.length && selection.omitted) {
      log.warn(
        `native handoff allowance (${allowanceBytes} bytes) cannot fit any history; ${selection.omitted} turns stay in the session transcript`,
      );
    }
    if (selection.omitted) {
      await emitBoundedContextNotice(input, sessionKey);
    }
    const pointer: AgentMessage[] = selection.pointer
      ? [{ role: "user", content: selection.pointer, timestamp: 0 }]
      : [];
    return [...pointer, ...selection.values, ...active];
  };

  return {
    prepareBoundedSeed: (request) => withSource(() => prepare(request), request.signal),
    prepareContextMedia:
      prepareMedia &&
      (async (request: AgentHarnessContextMediaRequest) => {
        assertStart();
        return preparedMedia.get(request.message) ?? (await prepareMedia(request));
      }),
  };
}

/**
 * Bounded view for a direct model switch, selected from raw transcript entries. When the
 * loaded branch holds the history before the latest switch boundary, switch boundaries are
 * skipped, so a later switch never pins or nests a handoff summary and omitted ids always
 * name real transcript entries. A branch hydrated from that boundary keeps it as the pinned
 * summary, since it is the only loaded form of the older history. The latest user turn and
 * everything after it stay intact.
 */
function selectModelSwitchHandoff(
  sessionManager: SessionManager,
  sessionKey: string,
  maxBytes: number,
) {
  const loaded = sessionManager.getBranch();
  const handoff = loaded.findLast((entry) => readModelSwitchHandoffTarget(entry));
  const keptIndex =
    handoff?.type === "compaction"
      ? loaded.findIndex((entry) => entry.id === handoff.firstKeptEntryId)
      : -1;
  const branch = loaded.slice(0, keptIndex).some((entry) => entry.type === "message")
    ? loaded.filter((entry) => !readModelSwitchHandoffTarget(entry))
    : loaded;
  const context = Array.from(iterateSessionContextEntries(branch)).flatMap((selection) => {
    const message = projectSessionContextMessage(selection);
    return message ? [{ id: selection.entry.id, message }] : [];
  });
  const current = context.findLastIndex(({ message }) => message.role === "user");
  if (current <= 0) {
    return undefined;
  }
  const older = context.slice(0, current);
  const items = older.flatMap(({ id, message }) => {
    const value = renderHandoffText(stubHandoffToolResult(message, id));
    return value ? [{ value, role: message.role, bytes: Buffer.byteLength(value) + 2, id }] : [];
  });
  const summary = items[0]?.role === "compactionSummary" ? items[0] : undefined;
  const previousModel = previousHandoffModel(older.map(({ message }) => message));
  const selection = selectHandoff({
    items: summary ? items.slice(1) : items,
    summary,
    maxBytes,
    pointer: { sessionKey, previousModel, historyTool: true },
  });
  return {
    selection,
    previousModel,
    firstKeptEntryId: context[current]!.id,
    tokensBefore: Math.ceil(
      older.reduce((sum, { message }) => sum + Buffer.byteLength(JSON.stringify(message)), 0) / 4,
    ),
  };
}

/**
 * The one switch decision for an attempt on the direct-API path, computed once in session
 * preparation (which keys the prompt cache to it) and read by history preparation (which
 * writes the boundary). A bounded handoff applies only when the attempt runs the session's
 * selected model (not a fallback candidate or a hook reroute) on a turn after another model,
 * that model has not replied since the latest boundary, sessions_history is callable, and
 * the bounded view would omit something. Fallbacks and the return to the primary therefore
 * replay in full and stay cache-warm; a small chat replays in full.
 */
export function decideModelSwitchHandoff(params: {
  sessionManager: SessionManager;
  attempt: Pick<
    EmbeddedRunAttemptInternalParams,
    | "config"
    | "contextTokenBudget"
    | "fallbackActive"
    | "model"
    | "modelId"
    | "modelSelectionChangedByHook"
    | "operation"
    | "provider"
    | "sessionKey"
    | "sessionPersistence"
  >;
  /** The run's context engine id, when one is active. */
  contextEngineId?: string;
  historyToolAvailable: boolean;
}): { maxBytes: number } | undefined {
  const { sessionManager, attempt } = params;
  const { provider, modelId, sessionKey } = attempt;
  if (
    !sessionKey ||
    attempt.sessionPersistence === "detached" ||
    attempt.operation === "settled-tool-finalization" ||
    (params.contextEngineId !== undefined && params.contextEngineId !== "legacy") ||
    attempt.fallbackActive ||
    attempt.modelSelectionChangedByHook ||
    !params.historyToolAvailable ||
    // A copied fork replays its parent's turns; it keeps full replay.
    sessionManager.getHeader()?.inheritedThrough?.length ||
    !isModelSwitchTurn(sessionManager, attempt)
  ) {
    return undefined;
  }
  const branch = sessionManager.getBranch();
  const boundary = branch.findLastIndex((entry) => entry.type === "compaction");
  // A retry of the switch turn finds its own boundary and must not write a second one.
  if (
    boundary >= 0 &&
    readModelSwitchHandoffTarget(branch[boundary]!) === `${provider}/${modelId}`
  ) {
    return undefined;
  }
  const repliedSinceBoundary = branch
    .slice(boundary + 1)
    .some(
      (entry) =>
        entry.type === "message" &&
        entry.message.role === "assistant" &&
        entry.message.provider === provider &&
        entry.message.model === modelId,
    );
  if (repliedSinceBoundary) {
    return undefined;
  }
  const maxBytes = handoffMaxBytes(
    floorPositiveFiniteNumber(attempt.contextTokenBudget) || DEFAULT_CONTEXT_TOKENS,
    resolveMaxActiveTranscriptBytes(attempt.config),
  );
  const handoff = selectModelSwitchHandoff(sessionManager, sessionKey, maxBytes);
  return handoff?.selection.omitted ? { maxBytes } : undefined;
}

/**
 * First turn after a direct model switch (see `decideModelSwitchHandoff`): persist the
 * bounded handoff once as an ordinary compaction boundary, with no model call, marked in
 * its details so compactors treat it as history and later switches re-select past it.
 * Later turns replay from this boundary, so the new provider's prompt prefix is stable.
 */
export async function persistModelSwitchHandoff(params: {
  sessionManager: SessionManager;
  sessionKey: string;
  model: string;
  maxBytes: number;
  observer: BoundedContextObserver;
}): Promise<void> {
  const handoff = selectModelSwitchHandoff(
    params.sessionManager,
    params.sessionKey,
    params.maxBytes,
  );
  if (!handoff) {
    log.warn("model switch handoff found no current turn; replaying the full transcript");
    return;
  }
  const { selection } = handoff;
  await params.sessionManager.appendCompactionAsync(
    [selection.pointer, ...selection.values].filter(Boolean).join("\n\n"),
    handoff.firstKeptEntryId,
    handoff.tokensBefore,
    {
      readFiles: [],
      modifiedFiles: [],
      modelSwitchHandoff: {
        to: params.model,
        ...(handoff.previousModel ? { from: handoff.previousModel } : {}),
      },
    } satisfies CompactionDetails,
  );
  await emitBoundedContextNotice(params.observer, params.sessionKey);
}
