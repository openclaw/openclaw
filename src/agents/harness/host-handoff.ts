import { floorPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { IMAGE_BLOCK_TOKENS } from "../../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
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
import type { EmbeddedRunAttemptInternalParams } from "../embedded-agent-runner/run/internal-params.js";
import { readSessionManagerContextAsync } from "../sessions/session-manager-incognito.js";
import type { SessionManager } from "../sessions/session-manager.js";
import {
  HANDOFF_MAX_BYTES,
  previousHandoffModel,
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
  const configuredBytes = resolveMaxActiveTranscriptBytes(config);
  // Without an active-transcript limit, Codex keeps its prompt continuity projection.
  if (
    !target ||
    !agentId ||
    !sessionId ||
    !sessionKey ||
    !storePath ||
    !workspaceDir ||
    configuredBytes === undefined ||
    (contextEngine && contextEngine.info.id !== "legacy")
  ) {
    return undefined;
  }
  const maxActiveBytes = Math.min(configuredBytes, HANDOFF_MAX_BYTES);
  const hostTokens = floorPositiveFiniteNumber(input.contextTokenBudget) || DEFAULT_CONTEXT_TOKENS;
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
      bytes: Buffer.byteLength(JSON.stringify(message)) + 1 + (extraBytes.get(message) ?? 0),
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
      const data = { phase: "context_bounded" as const, message: BOUNDED_CONTEXT_NOTICE };
      // Host-prepared seed notices bypass the native projector that publishes run events
      // (#181835), so channel conversations' Control UI panes still see the warning.
      if (input.runId) {
        emitAgentEvent({ runId: input.runId, sessionKey, stream: "compaction", data });
      }
      // Advisory observer; its failure must not abort the turn (#177453).
      try {
        await input.onAgentEvent?.({ stream: "compaction", data });
      } catch (error) {
        log.warn(`bounded handoff observer failed: ${formatErrorMessage(error)}`);
      }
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
 * First turn after a direct model switch: persist the bounded handoff once as an ordinary
 * compaction boundary, with no model call. The latest user turn and everything after it
 * (an in-flight tool loop on a mid-run fallback) stay intact; older history becomes the
 * pointer plus packed text. Later turns replay from this boundary, so the new provider's
 * prompt prefix is stable from the next turn.
 */
export async function persistModelSwitchHandoff(params: {
  sessionManager: SessionManager;
  sessionKey: string;
  historyTool: boolean;
}): Promise<boolean> {
  const context = Array.from(
    iterateSessionContextEntries(params.sessionManager.getBranch()),
  ).flatMap((selection) => {
    const message = projectSessionContextMessage(selection);
    return message ? [{ id: selection.entry.id, message }] : [];
  });
  const current = context.findLastIndex(({ message }) => message.role === "user");
  if (current <= 0) {
    return false;
  }
  const older = context.slice(0, current);
  const items = older.flatMap(({ id, message }) => {
    const value = renderHandoffText(stubHandoffToolResult(message, id));
    return value ? [{ value, role: message.role, bytes: Buffer.byteLength(value) + 2, id }] : [];
  });
  const summary = items[0]?.role === "compactionSummary" ? items[0] : undefined;
  const selection = selectHandoff({
    items: summary ? items.slice(1) : items,
    summary,
    maxBytes: HANDOFF_MAX_BYTES,
    pointer: {
      sessionKey: params.sessionKey,
      previousModel: previousHandoffModel(older.map(({ message }) => message)),
      historyTool: params.historyTool,
    },
  });
  const tokensBefore = Math.ceil(
    older.reduce((sum, { message }) => sum + Buffer.byteLength(JSON.stringify(message)), 0) / 4,
  );
  await params.sessionManager.appendCompactionAsync(
    [selection.pointer, ...selection.values].filter(Boolean).join("\n\n"),
    context[current]!.id,
    tokensBefore,
  );
  return true;
}
