import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  isEchoedAssistantMessage,
  projectAgentHarnessTranscriptMessageForDisplay,
  restorePreparedUserTurnOperationalMetaForRuntime,
  runAgentHarnessBeforeMessageWriteHook,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  copyInternalToolResultState,
  isActiveTurnTainted,
  messageTaintsTurn,
  withAssistantTurnTaint,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  createSessionTurnHistory,
  type SessionTranscriptTargetParams,
  type TranscriptEntryAnchor,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createInMemoryTurnHistory, type AttemptTurnHistory } from "./attempt-transcript-memory.js";
import {
  isCompatibleSingletonRewrite,
  isCompleteToolGroup,
  isSameUserTurn,
  projectReplayPayload,
  readIdempotencyKey,
  userText,
  type AttemptTranscriptMessage as TranscriptMessage,
} from "./attempt-transcript-replay.js";
import type { AttemptParamsLike } from "./attempt-types.js";

type TranscriptRecorder = NonNullable<AttemptParamsLike["userTurnTranscriptRecorder"]>;
type AppendResult =
  | {
      anchor?: TranscriptEntryAnchor;
      appended: boolean;
      message: TranscriptMessage;
      messageId: string;
    }
  | undefined;
type PendingWrite = {
  eventId?: string;
  message: TranscriptMessage & { idempotencyKey: string };
  recorder?: TranscriptRecorder;
};
type ToolGroup = {
  assistant: PendingWrite;
  assistantKey: string;
  order: string[];
  results: Map<string, PendingWrite>;
};
type PersistenceReceipt = ReturnType<typeof createDeferred<void>>;

type TurnTaintMetadata = { resultContentSource?: "network"; turnTainted?: true };

function readTurnTaintMetadata(message: AgentMessage): TurnTaintMetadata | undefined {
  const metadata = (message as unknown as Record<string, unknown>)["__openclaw"];
  return metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? (metadata as TurnTaintMetadata)
    : undefined;
}

export type AttemptTranscriptJournal = ReturnType<typeof createAttemptTranscriptJournal>;

export function createAttemptTranscriptJournal(params: {
  abortSession: () => Promise<void>;
  attempt: AttemptParamsLike;
  messages: AgentMessage[];
  onInitialSdkUserValidated?: () => void;
  sdkSessionId: string;
  storageWaitSignal?: AbortSignal;
  suppressEchoedAssistantInstruction?: string;
}) {
  const hiddenTurn = params.attempt.trigger === "memory";
  const projectDisplay = (message: AgentMessage) =>
    projectAgentHarnessTranscriptMessageForDisplay({
      hidden:
        hiddenTurn ||
        params.attempt.privateCompletion === true ||
        (message as { display?: boolean }).display === false,
      privateCompletion: params.attempt.privateCompletion,
      inputProvenance: params.attempt.inputProvenance,
      message,
    });
  const messagesSnapshot = [...params.messages];
  const snapshotIdempotencyKeys = new Set(
    messagesSnapshot.flatMap((message) => {
      const key = readIdempotencyKey(message);
      return key && isCurrentJournalIdentity(key, params) ? [key] : [];
    }),
  );
  const replaceTailUser = (
    current: Extract<AgentMessage, { role: "user" }> | undefined,
    next?: AgentMessage,
  ) => {
    if (isSameUserTurn(messagesSnapshot.at(-1), current, `${params.attempt.runId}:user`)) {
      const removed = messagesSnapshot.pop();
      const removedKey = removed ? readIdempotencyKey(removed) : undefined;
      if (removedKey && isCurrentJournalIdentity(removedKey, params)) {
        snapshotIdempotencyKeys.delete(removedKey);
      }
    }
    if (next) {
      messagesSnapshot.push(next);
      const nextKey = readIdempotencyKey(next);
      if (nextKey && isCurrentJournalIdentity(nextKey, params)) {
        snapshotIdempotencyKeys.add(nextKey);
      }
    }
  };
  const currentUser = params.attempt.userTurnTranscriptRecorder?.message;
  if (currentUser) {
    replaceTailUser(currentUser, projectDisplay(currentUser));
  }
  let turnTainted =
    params.attempt.isTurnTainted?.() === true || isActiveTurnTainted(messagesSnapshot);
  const manager = params.attempt.sessionManager;
  const target =
    manager && !manager.getSessionTarget() ? undefined : resolveTranscriptTarget(params.attempt);
  const memorySessionId = target ? undefined : manager!.getSessionId();
  const assertMemoryCurrent = () => {
    if (!target && (manager!.getSessionTarget() || manager!.getSessionId() !== memorySessionId)) {
      throw new Error("Copilot caller-owned transcript changed during attempt");
    }
  };
  const history: AttemptTurnHistory = target
    ? createSessionTurnHistory({
        ...target,
        config: params.attempt.config,
        runId: params.attempt.runId,
        signal: params.storageWaitSignal,
      })
    : createInMemoryTurnHistory(manager!, assertMemoryCurrent);
  const seenEventIds = new Set<string>();
  const deferredUserWrites: PendingWrite[] = [];
  let pendingTools: ToolGroup | undefined;
  let queue = Promise.resolve();
  let firstFailure: Error | undefined;
  const sdkUserPersistenceReceipts = new Map<string, PersistenceReceipt>();
  const sdkUserRecorders = new Map<string, TranscriptRecorder>();
  let abortPromise: Promise<void> | undefined;
  let replayInvalid = false;
  let initialSdkUserObserved = false;
  let initialSdkUserValidated = false;
  let persistedInitialUser: Extract<AgentMessage, { role: "user" }> | undefined;
  let suppressedFinalizationUserEventId: string | undefined;
  let pendingSdkHistoryTruncateEventId: string | undefined;
  let latestAssistantKey: string | undefined;
  let assistantTranscriptOwned = false;
  let assistantTranscriptIdempotencyKey: string | undefined;
  let terminalAnchor: TranscriptEntryAnchor | undefined;

  const captureFailure = (error: unknown) => {
    if (firstFailure) {
      return;
    }
    firstFailure = error instanceof Error ? error : new Error(String(error));
    replayInvalid = true;
    pendingTools = undefined;
    for (const receipt of sdkUserPersistenceReceipts.values()) {
      receipt.reject(firstFailure);
    }
    abortPromise = params.abortSession().catch(() => undefined);
  };
  const sdkUserPersistenceReceipt = (eventId: string) => {
    let receipt = sdkUserPersistenceReceipts.get(eventId);
    if (!receipt) {
      receipt = createDeferred<void>();
      void receipt.promise.catch(() => undefined);
      sdkUserPersistenceReceipts.set(eventId, receipt);
      if (firstFailure) {
        receipt.reject(firstFailure);
      }
    }
    return receipt;
  };
  const claim = (eventId: string) =>
    !firstFailure && !seenEventIds.has(eventId) && Boolean(seenEventIds.add(eventId));

  const schedule = (task: () => Promise<void> | void) => {
    if (firstFailure) {
      return;
    }
    queue = queue.then(() => (firstFailure ? undefined : task())).catch(captureFailure);
  };

  const prepare = (
    message: TranscriptMessage,
    options: { singleton?: boolean } = {},
  ): TranscriptMessage | undefined => {
    assertMemoryCurrent();
    const originalReplayPayload = projectReplayPayload(message);
    const hooked = runAgentHarnessBeforeMessageWriteHook({
      message: structuredClone(message) as TranscriptMessage,
      agentId: (target ?? params.attempt).agentId,
      sessionKey: (target ?? params.attempt).sessionKey,
      prepareAssistantTranscriptMessage:
        options.singleton && !hiddenTurn
          ? params.attempt.prepareAssistantTranscriptMessage
          : undefined,
    });
    assertMemoryCurrent();
    if (!hooked) {
      return undefined;
    }
    if (
      !isDeepStrictEqual(originalReplayPayload, projectReplayPayload(hooked as TranscriptMessage))
    ) {
      replayInvalid = true;
    }
    const idempotencyKey = (message as { idempotencyKey?: string }).idempotencyKey;
    const taintMetadata = readTurnTaintMetadata(message);
    const toolIdentity =
      message.role === "toolResult"
        ? { toolCallId: message.toolCallId, toolName: message.toolName }
        : {};
    const projected = projectDisplay({
      ...hooked,
      ...toolIdentity,
      ...(taintMetadata
        ? { __openclaw: { ...readTurnTaintMetadata(hooked), ...taintMetadata } }
        : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(message.role === "user" && message.provenance ? { provenance: message.provenance } : {}),
      ...((message as { display?: boolean }).display === false ? { display: false } : {}),
    }) as TranscriptMessage;
    const prepared =
      message.role === "user"
        ? restorePreparedUserTurnOperationalMetaForRuntime({
            runtimeMessage: projected,
            preparedMessage: message,
          })
        : projected;
    return options.singleton && !isCompatibleSingletonRewrite(message, prepared)
      ? undefined
      : prepared;
  };

  const save = async (writes: PendingWrite[], group?: ToolGroup) => {
    assertMemoryCurrent();
    const saved = await history.append(
      writes.map((write) => write.message),
      {
        prepare: (message) => {
          const prepared = prepare(message, { singleton: !group });
          if (
            !prepared ||
            (group &&
              (prepared.role !== message.role ||
                (prepared.role === "assistant" &&
                  !isCompleteToolGroup(
                    [prepared, ...group.order.map((id) => group.results.get(id)!.message)],
                    group.order,
                  ))))
          ) {
            return undefined;
          }
          return { ...prepared, idempotencyKey: message.idempotencyKey };
        },
      },
    );
    if (!saved.length) {
      return undefined;
    }
    // SAFETY: Each result carries the user, assistant or toolResult message this call supplied.
    const results = saved as Array<NonNullable<AppendResult>>;
    if (
      group &&
      !isCompleteToolGroup(
        results.map((result) => result.message),
        group.order,
      )
    ) {
      throw new Error("Copilot transcript replayed an invalid tool group");
    }
    replayInvalid ||= results.some(
      (result, index) =>
        !isDeepStrictEqual(
          projectReplayPayload(writes[index]!.message),
          projectReplayPayload(result.message),
        ),
    );
    return results;
  };

  const append = async (write: PendingWrite): Promise<AppendResult> => {
    const result = (await save([write]))?.[0];
    if (!result) {
      write.recorder?.markBlocked();
    } else if (result.message.role === "user") {
      write.recorder?.markRuntimePersisted(result.message, result.anchor, {
        appended: result.appended,
      });
    }
    return result;
  };

  const accept = (result: AppendResult) => {
    if (!result) {
      return;
    }
    const key = readIdempotencyKey(result.message);
    const snapshotKey = key && isCurrentJournalIdentity(key, params) ? key : undefined;
    if (!snapshotKey || !snapshotIdempotencyKeys.has(snapshotKey)) {
      messagesSnapshot.push(result.message);
      if (snapshotKey) {
        snapshotIdempotencyKeys.add(snapshotKey);
      }
    }
  };
  const ownAssistant = (key: string, persisted: boolean, anchor?: TranscriptEntryAnchor) => {
    if (latestAssistantKey === key) {
      assistantTranscriptOwned = true;
      assistantTranscriptIdempotencyKey = persisted ? key : undefined;
      terminalAnchor = persisted ? anchor : undefined;
    }
  };

  const drainQueue = async () => {
    while (true) {
      const tail = queue;
      await tail;
      if (tail === queue) {
        break;
      }
    }
  };

  const barrier = async (boundary: string) => {
    await drainQueue();
    if (!firstFailure) {
      await Promise.resolve();
      await drainQueue();
    }
    if (!firstFailure && pendingTools) {
      captureFailure(
        new Error(
          `Copilot transcript reached ${boundary} with unresolved tool results: ${pendingTools.order.join(", ")}`,
        ),
      );
    }
    if (abortPromise) {
      await abortPromise;
    }
    if (firstFailure) {
      const error = new Error(
        `[copilot-attempt] saved transcript persistence failed: ${firstFailure.message}`,
        { cause: firstFailure },
      ) as Error & { code?: string };
      error.code = "transcript_persistence_failed";
      throw error;
    }
  };

  return {
    async sendSdkUser(send: () => Promise<string>, recorder?: TranscriptRecorder) {
      if (!recorder) {
        return await send();
      }
      const registration = createDeferred<void>();
      schedule(() => registration.promise);
      try {
        const messageId = await send();
        sdkUserRecorders.set(messageId, recorder);
        recorder.markSentToProvider?.();
        recorder.markRuntimePersistencePending(sdkUserPersistenceReceipt(messageId).promise);
        return messageId;
      } finally {
        registration.resolve();
      }
    },
    markReplayIncomplete() {
      replayInvalid = true;
    },
    recordAssistantProjectionGap() {
      replayInvalid = true;
      latestAssistantKey = undefined;
      assistantTranscriptOwned = false;
      assistantTranscriptIdempotencyKey = undefined;
      terminalAnchor = undefined;
    },
    async persistInitialUser() {
      const recorder = params.attempt.userTurnTranscriptRecorder;
      if (!recorder) {
        captureFailure(new Error("Copilot transcript requires a user-turn recorder"));
        return await barrier("user prompt");
      }
      if (recorder.isBlocked()) {
        replayInvalid = true;
        replaceTailUser(recorder.message);
        return;
      }
      const persistence = (async () => {
        const resolved = await recorder.resolveMessage();
        if (!resolved) {
          throw new Error("Copilot transcript user turn resolved without a message");
        }
        const outcome = await append({
          message: {
            ...resolved,
            idempotencyKey: `${params.attempt.runId}:user`,
          },
        });
        replaceTailUser(currentUser);
        if (!outcome) {
          replayInvalid = true;
          recorder.markBlocked();
          return;
        }
        const persisted = outcome.message as Extract<AgentMessage, { role: "user" }>;
        accept(outcome);
        persistedInitialUser = persisted;
        terminalAnchor = outcome.anchor;
        recorder.markRuntimePersisted(persisted, outcome.anchor, { appended: outcome.appended });
        params.attempt.onUserMessagePersisted?.(persisted);
      })();
      recorder.markRuntimePersistencePending(persistence);
      await persistence.catch(captureFailure);
      await barrier("user prompt");
    },
    recordSdkUser(input: {
      eventId: string;
      message: Extract<AgentMessage, { role: "user" }> & { idempotencyKey: string };
      autopilotContinuation: boolean;
      replayIncomplete?: boolean;
    }) {
      const persistenceReceipt = sdkUserPersistenceReceipt(input.eventId);
      if (!claim(input.eventId)) {
        return;
      }
      replayInvalid ||= input.replayIncomplete === true;
      if (!initialSdkUserObserved && !input.autopilotContinuation) {
        initialSdkUserObserved = true;
        if (
          !persistedInitialUser ||
          userText(persistedInitialUser.content) !== userText(input.message.content)
        ) {
          replayInvalid = true;
          if (
            !persistedInitialUser &&
            params.suppressEchoedAssistantInstruction &&
            userText(input.message.content).trim() ===
              params.suppressEchoedAssistantInstruction.trim()
          ) {
            suppressedFinalizationUserEventId = input.eventId;
          }
        } else {
          initialSdkUserValidated = true;
          params.onInitialSdkUserValidated?.();
        }
        persistenceReceipt.resolve();
        return;
      }
      initialSdkUserObserved = true;
      schedule(async () => {
        const recorder = sdkUserRecorders.get(input.eventId);
        sdkUserRecorders.delete(input.eventId);
        const preparedMessage = await recorder?.resolveMessage();
        const write: PendingWrite = {
          eventId: input.eventId,
          message: {
            ...restorePreparedUserTurnOperationalMetaForRuntime({
              runtimeMessage: input.message,
              preparedMessage,
            }),
            idempotencyKey: input.message.idempotencyKey,
          },
          recorder,
        };
        if (pendingTools) {
          deferredUserWrites.push(write);
          return;
        }
        const outcome = await append(write);
        if (!outcome) {
          replayInvalid = true;
          persistenceReceipt.reject(new Error("Copilot steering user write was suppressed"));
          return;
        }
        accept(outcome);
        persistenceReceipt.resolve();
      });
    },
    recordAssistant(input: {
      eventId: string;
      message: Extract<AgentMessage, { role: "assistant" }>;
      replayIncomplete?: boolean;
      toolCallIds: string[];
    }) {
      if (!claim(input.eventId)) {
        return;
      }
      replayInvalid ||= input.replayIncomplete === true;
      const message = withAssistantTurnTaint(input.message, turnTainted);
      if (
        params.suppressEchoedAssistantInstruction &&
        input.toolCallIds.length === 0 &&
        isEchoedAssistantMessage(message, params.suppressEchoedAssistantInstruction)
      ) {
        pendingSdkHistoryTruncateEventId ??= suppressedFinalizationUserEventId ?? input.eventId;
        return;
      }
      pendingSdkHistoryTruncateEventId = undefined;
      suppressedFinalizationUserEventId = undefined;
      const key = `copilot-sdk:${params.sdkSessionId}:${input.eventId}`;
      latestAssistantKey = key;
      assistantTranscriptOwned = false;
      assistantTranscriptIdempotencyKey = undefined;
      terminalAnchor = undefined;
      schedule(async () => {
        if (pendingTools) {
          throw new Error("Copilot emitted an assistant message before tool results settled");
        }
        const write = {
          eventId: input.eventId,
          message: { ...message, idempotencyKey: key },
        };
        if (input.toolCallIds.length > 0) {
          pendingTools = {
            assistant: write,
            assistantKey: key,
            order: input.toolCallIds,
            results: new Map(),
          };
          return;
        }
        const outcome = await append(write);
        if (!outcome) {
          replayInvalid = true;
        }
        ownAssistant(key, Boolean(outcome), outcome?.anchor);
        accept(outcome);
      });
    },
    recordToolResult(input: {
      eventId: string;
      message: Extract<AgentMessage, { role: "toolResult" }>;
      replayIncomplete?: boolean;
    }) {
      if (!claim(input.eventId)) {
        return;
      }
      turnTainted ||= messageTaintsTurn(input.message);
      schedule(async () => {
        const group = pendingTools;
        if (!group || !group.order.includes(input.message.toolCallId)) {
          throw new Error(`Copilot emitted an unmatched tool result: ${input.message.toolCallId}`);
        }
        group.results.set(input.message.toolCallId, {
          eventId: input.eventId,
          message: copyInternalToolResultState(input.message, {
            ...input.message,
            idempotencyKey: `copilot-sdk:${params.sdkSessionId}:${input.eventId}`,
          }),
        });
        replayInvalid ||= input.replayIncomplete === true;
        if (!group.order.every((toolCallId) => group.results.has(toolCallId))) {
          return;
        }
        const results = await save(
          [group.assistant, ...group.order.map((id) => group.results.get(id)!)],
          group,
        );
        if (!results) {
          replayInvalid = true;
          ownAssistant(group.assistantKey, false);
        } else {
          for (const result of results) {
            if (result.message.role === "toolResult" && result.appended) {
              copyInternalToolResultState(
                group.results.get(result.message.toolCallId)!.message,
                result.message,
              );
            }
            accept(result);
          }
          ownAssistant(group.assistantKey, true, results.at(-1)?.anchor);
        }
        pendingTools = undefined;
        const deferredReceipts: PersistenceReceipt[] = [];
        for (const write of deferredUserWrites.splice(0)) {
          const outcome = await append(write);
          if (!outcome) {
            replayInvalid = true;
            if (write.eventId) {
              sdkUserPersistenceReceipt(write.eventId).reject(
                new Error("Copilot steering user write was suppressed"),
              );
            }
            continue;
          }
          accept(outcome);
          if (write.eventId) {
            deferredReceipts.push(sdkUserPersistenceReceipt(write.eventId));
          }
        }
        for (const receipt of deferredReceipts) {
          receipt.resolve();
        }
      });
    },
    waitForSdkUserPersisted(eventId: string) {
      return sdkUserPersistenceReceipt(eventId).promise;
    },
    consumePendingSdkHistoryTruncateEventId() {
      const eventId = pendingSdkHistoryTruncateEventId;
      pendingSdkHistoryTruncateEventId = undefined;
      return eventId;
    },
    barrier,
    hasFailed: () => firstFailure !== undefined,
    snapshot: () => ({
      assistantTranscriptOwned,
      assistantTranscriptIdempotencyKey,
      terminalAnchor,
      initialSdkUserValidated,
      messagesSnapshot: [...messagesSnapshot],
      replayInvalid,
    }),
  };
}

function resolveTranscriptTarget(attempt: AttemptParamsLike): SessionTranscriptTargetParams {
  const sessionId = normalizeOptionalString(attempt.sessionTarget?.sessionId);
  const sessionKey = normalizeOptionalString(attempt.sessionTarget?.sessionKey);
  const storePath = normalizeOptionalString(attempt.sessionTarget?.storePath);
  if (!sessionId || !sessionKey || !storePath) {
    const error = new Error(
      "[copilot-attempt] saved transcript persistence requires an exact runtime session target",
    ) as Error & { code?: string };
    error.code = "transcript_persistence_failed";
    throw error;
  }
  const agentId = normalizeOptionalString(attempt.sessionTarget?.agentId ?? attempt.agentId);
  return { sessionId, sessionKey, storePath, ...(agentId ? { agentId } : {}) };
}

function isCurrentJournalIdentity(
  key: string,
  params: { attempt: AttemptParamsLike; sdkSessionId: string },
): boolean {
  return (
    key === `${params.attempt.runId}:user` || key.startsWith(`copilot-sdk:${params.sdkSessionId}:`)
  );
}
