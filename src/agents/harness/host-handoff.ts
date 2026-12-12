import { floorPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { IMAGE_BLOCK_TOKENS } from "../../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import {
  BOUNDED_CONTEXT_NOTICE,
  resolveMaxActiveTranscriptBytes,
} from "../../context-engine/transcript-byte-limit.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { log } from "../embedded-agent-runner/logger.js";
import type { EmbeddedRunAttemptInternalParams } from "../embedded-agent-runner/run/internal-params.js";
import { readSessionManagerContextAsync } from "../sessions/session-manager-incognito.js";
import {
  handoffMaxBytes,
  handoffMessageBytes,
  previousHandoffModel,
  selectHandoff,
  type HandoffItem,
} from "./context-handoff.js";
import type {
  AgentHarnessContextMedia,
  AgentHarnessContextMediaRequest,
  AgentHarnessHostCapabilities,
} from "./host-capability-types.js";

/** Upper bound for the note a caller writes in place of an omitted album's pixels. */
const IMAGE_OMISSION_NOTE_BYTES = 128;

function combineSignals(first?: AbortSignal, second?: AbortSignal) {
  return first && second ? AbortSignal.any([first, second]) : (first ?? second);
}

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
          stubToolResults: true,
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
      const restored = new Map<AgentMessage, AgentHarnessContextMedia>();
      for (const message of [...history, ...active]) {
        if (message.role === "user" || message.role === "assistant") {
          restored.set(message, await prepareMedia({ message, maxChars: allowanceBytes }));
        }
      }
      // The caller's photo policy drops older image-only pixels; drop them before charging.
      const keepImagesOf =
        request.imageHistory === "latest-turn"
          ? [...history, ...active].findLast(
              (message) => message.role === "user" && restored.get(message)?.imageOnly,
            )
          : undefined;
      const historyMessages = new Set(history);
      for (const [message, restoredMedia] of restored) {
        const omitPixels =
          request.imageHistory !== undefined &&
          restoredMedia.imageOnly === true &&
          message !== keepImagesOf;
        const prepared =
          omitPixels && historyMessages.has(message)
            ? { ...restoredMedia, images: [] }
            : restoredMedia;
        preparedMedia.set(message, prepared);
        // Charge restored images at their encoded size, as Codex delivery measures them, and
        // an omitted album at the note the caller adds in place of its pixels.
        extraBytes.set(
          message,
          Buffer.byteLength(prepared.text ?? "") +
            (prepared.text ? 2 : 0) +
            (omitPixels ? IMAGE_OMISSION_NOTE_BYTES : 0) +
            prepared.images.reduce(
              (bytes, image) =>
                bytes + Math.max(IMAGE_BLOCK_TOKENS * 4, Buffer.byteLength(JSON.stringify(image))),
              0,
            ),
        );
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
