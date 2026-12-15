import {
  embeddedAgentLog,
  type AgentMessage,
  cancelPendingAgentQuestionForSession,
  claimPendingAgentQuestionAnswer,
  type setActiveEmbeddedRun,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { NativeSessionBindingAuthority } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { hasPromptImageInput } from "openclaw/plugin-sdk/session-transcript-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import {
  isCodexAppServerIndeterminateRequestCancellationError,
  isCodexAppServerIndeterminateTransportError,
  isCodexAppServerOverloadError,
  isCodexAppServerPrewriteRequestCancellationError,
  type CodexAppServerClient,
} from "./client.js";
import { CODEX_TURN_START_TEXT_INPUT_MAX_CHARS } from "./context-engine-projection.js";
import type { CodexAppServerRequestParams, CodexUserInput } from "./protocol.js";
import { CodexAppServerScopedRequestRejectedError } from "./rpc-error.js";

const CODEX_STEER_ALL_DEBOUNCE_MS = 500;
const CODEX_STEER_TERMINAL_DRAIN_MS = 1_000;
type Injection = NonNullable<Parameters<typeof setActiveEmbeddedRun>[1]["messageInjectionV2"]>;
type AgentHarnessQueueMessageOptions = NonNullable<Parameters<Injection["queueMessage"]>[1]>;
export type CodexSteeringPreparation = Parameters<
  NonNullable<NativeSessionBindingAuthority["withPreparedCurrent"]>
>[1][number];
export type CodexQuestionInputAuthority = NonNullable<
  Parameters<typeof claimPendingAgentQuestionAnswer>[0]["authority"]
>;

export function shouldCancelCodexQuestionForImage(options?: CodexSteeringQueueOptions): boolean {
  return (
    options?.isInboundUserMessage === true &&
    options.allowPendingUserInputAnswer !== false &&
    hasPromptImageInput(options)
  );
}

export function createCodexQuestionInputHandlers(sessionKey: string, assertActive: () => void) {
  const questionAuthority = (
    kind: CodexQuestionInputAuthority["kind"],
    assertSource: (() => void) | undefined,
    toolAuthorityPreparation?: CodexSteeringPreparation,
  ): CodexQuestionInputAuthority => ({
    kind,
    toolAuthorityPreparation,
    assertCurrent: () => {
      assertSource?.();
      assertActive();
    },
  });
  const claimPendingUserInputAnswer = async (
    text: string,
    optionsLocal?: CodexSteeringQueueOptions,
    assertCurrent?: () => void,
    authorityKind: CodexQuestionInputAuthority["kind"] = assertCurrent ? "source-bound" : "run",
    toolAuthorityPreparation?: CodexSteeringPreparation,
  ) => {
    if (
      optionsLocal?.isInboundUserMessage !== true ||
      optionsLocal.allowPendingUserInputAnswer === false ||
      hasPromptImageInput(optionsLocal)
    ) {
      return false;
    }
    assertActive();
    return await claimPendingAgentQuestionAnswer({
      sessionKey,
      text,
      authority: questionAuthority(authorityKind, assertCurrent, toolAuthorityPreparation),
      sourceRecorder: optionsLocal.userTurnTranscriptRecorder,
    });
  };
  const cancelPendingUserInput = (
    resolvedBy: string,
    assertCurrent?: () => void,
    authorityKind: CodexQuestionInputAuthority["kind"] = assertCurrent ? "source-bound" : "run",
    toolAuthorityPreparation?: CodexSteeringPreparation,
  ) =>
    cancelPendingAgentQuestionForSession({
      sessionKey,
      resolvedBy,
      authority: questionAuthority(authorityKind, assertCurrent, toolAuthorityPreparation),
    });
  return { claimPendingUserInputAnswer, cancelPendingUserInput };
}

export class CodexSteeringAcceptedUnconfirmedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CodexSteeringAcceptedUnconfirmedError";
  }
}

export type CodexSteeringQueueOptions = Pick<
  AgentHarnessQueueMessageOptions,
  | "debounceMs"
  | "images"
  | "imageOrder"
  | "media"
  | "isInboundUserMessage"
  | "isInboundUserReply"
  | "allowPendingUserInputAnswer"
  | "onQueueAccepted"
  | "onQueueSettled"
  | "userTurnTranscriptRecorder"
  | "waitForTranscriptCommit"
> & {
  currentInboundContext?: AgentHarnessQueueMessageOptions["currentInboundContext"] & {
    refreshQueuedMessage?: (prompt: string) => Promise<{ prompt: string } | undefined>;
  };
  onExecResultConsumed?: () => void;
};

type CodexSteeringCommitItem = Pick<
  CodexSteeringQueueOptions,
  "isInboundUserMessage" | "isInboundUserReply" | "userTurnTranscriptRecorder"
>;

function countTextCodePoints(text: string): number {
  let chars = 0;
  for (let offset = 0; offset < text.length; chars += 1) {
    offset += text.codePointAt(offset)! > 0xffff ? 2 : 1;
  }
  return chars;
}

export function createCodexSteeringQueue(params: {
  client: CodexAppServerClient;
  threadId: string;
  turnId: string;
  requestTimeoutMs: number;
  signal: AbortSignal;
  assertActive: () => void;
  withCurrent?: (write: () => void) => Promise<void>;
  withPreparedCurrent?: NativeSessionBindingAuthority["withPreparedCurrent"];
  prepareMessage: (
    text: string,
    options: CodexSteeringQueueOptions,
    assertCurrent: () => void,
  ) => Promise<{
    buildInput: () => CodexUserInput[];
    attachmentNote?: string;
    message: AgentMessage;
  }>;
  onConsumed?: (items: readonly CodexSteeringCommitItem[]) => void;
  beforeSubmit?: (items: readonly CodexSteeringCommitItem[]) => Promise<void>;
}) {
  type PendingSteerMessage = CodexSteeringQueueOptions & {
    assertCurrent: () => void;
    preparation?: CodexSteeringPreparation;
    acceptance: "open" | "accepted" | "rejected";
    text: string;
    resolve: () => void;
    reject: (error: unknown) => void;
  };
  type PreparedSteerMessage = PendingSteerMessage & {
    prepared: Awaited<ReturnType<typeof params.prepareMessage>>;
    submittedInput?: CodexUserInput[];
  };
  const requiresAnswer = (item: PendingSteerMessage) => !item.onExecResultConsumed;
  let acceptedInputRequiresAnswer = false;
  const acceptedMessages: AgentMessage[] = [];
  let batchedMessages: PendingSteerMessage[] = [];
  const dispatchedBatches = new Map<string, PreparedSteerMessage[]>();
  const pendingMessages = new Set<PendingSteerMessage>();
  const awaitingInference = new Set<PreparedSteerMessage>();
  const confirmationTimers = new Map<string, NodeJS.Timeout>();
  let batchTimer: NodeJS.Timeout | undefined;
  let batchSequence = 0;
  let sendChain: Promise<void> = Promise.resolve();
  let sealedError: Error | undefined;
  let closedError: Error | undefined;
  let terminalDrain: ReturnType<typeof createDeferred<void>> | undefined;

  const removeDispatchedBatch = (id: string) => {
    dispatchedBatches.delete(id);
    if (dispatchedBatches.size === 0) {
      terminalDrain?.resolve();
    }
  };

  const assertActive = () => {
    const unavailableError = closedError ?? sealedError;
    if (unavailableError) {
      throw unavailableError;
    }
    params.signal.throwIfAborted();
    params.assertActive();
  };

  const clearBatchTimer = () => {
    clearTimeout(batchTimer);
    batchTimer = undefined;
  };

  const reportItemAcceptance = (item: PendingSteerMessage, accepted: boolean) => {
    if (item.acceptance !== "open") {
      return;
    }
    item.acceptance = accepted ? "accepted" : "rejected";
    item.onQueueAccepted?.(accepted);
  };

  const acceptItem = (item: PreparedSteerMessage) => {
    if (item.acceptance === "open") {
      acceptedInputRequiresAnswer ||= requiresAnswer(item);
      acceptedMessages.push(item.prepared.message);
    }
    reportItemAcceptance(item, true);
  };

  const resolveItem = (item: PreparedSteerMessage) => {
    if (!pendingMessages.has(item)) {
      return;
    }
    acceptItem(item);
    pendingMessages.delete(item);
    item.onExecResultConsumed?.();
    item.onQueueSettled?.();
    item.resolve();
  };

  const rejectItem = (item: PendingSteerMessage, error: unknown) => {
    if (!pendingMessages.has(item)) {
      return;
    }
    pendingMessages.delete(item);
    reportItemAcceptance(item, false);
    item.onQueueSettled?.();
    item.reject(
      item.acceptance === "accepted"
        ? new CodexSteeringAcceptedUnconfirmedError(
            "Codex accepted steering but did not confirm transcript consumption",
            { cause: error },
          )
        : error,
    );
  };

  const closeQueue = (error: Error) => {
    if (closedError) {
      return;
    }
    closedError = error;
    params.signal.removeEventListener("abort", abortQueue);
    clearBatchTimer();
    batchedMessages = [];
    for (const batch of dispatchedBatches.values()) {
      for (const item of batch) {
        acceptItem(item);
      }
    }
    dispatchedBatches.clear();
    awaitingInference.clear();
    for (const timer of confirmationTimers.values()) {
      clearTimeout(timer);
    }
    confirmationTimers.clear();
    for (const item of pendingMessages) {
      rejectItem(item, error);
    }
    terminalDrain?.resolve();
  };
  const sealQueueAdmission = () => {
    if (sealedError || closedError) {
      return;
    }
    sealedError = new Error("codex app-server steering queue admission sealed");
    clearBatchTimer();
    batchedMessages = [];
    const dispatchedItems = new Set<PendingSteerMessage>([
      ...awaitingInference,
      ...[...dispatchedBatches.values()].flat(),
    ]);
    for (const item of pendingMessages) {
      if (!dispatchedItems.has(item)) {
        rejectItem(item, sealedError);
      }
    }
  };
  const abortQueue = () => {
    closeQueue(new Error("codex app-server steering queue aborted"));
  };
  const cancelQueue = () => {
    closeQueue(new Error("codex app-server steering queue cancelled"));
  };

  const sendBatch = async (items: PendingSteerMessage[]) => {
    const pendingItems = items.filter((item) => pendingMessages.has(item));
    let liveItems: PreparedSteerMessage[] = [];
    if (pendingItems.length === 0) {
      return;
    }
    let clientUserMessageId: string | undefined;
    let skippedRevokedBatch = false;
    let requested = false;
    try {
      assertActive();
      const prepared: PreparedSteerMessage[] = [];
      const isCurrent = (item: PendingSteerMessage) => {
        if (!pendingMessages.has(item)) {
          return false;
        }
        try {
          item.assertCurrent();
          return true;
        } catch (error) {
          rejectItem(item, error);
          return false;
        }
      };
      for (const item of pendingItems) {
        if (!isCurrent(item)) {
          continue;
        }
        try {
          if (item.currentInboundContext?.refreshQueuedMessage) {
            const edit = await item.currentInboundContext.refreshQueuedMessage(item.text);
            if (edit) {
              item.text = edit.prompt;
            }
          }
          prepared.push(
            Object.assign(item, {
              prepared: await params.prepareMessage(item.text, item, () => {
                assertActive();
                item.assertCurrent();
              }),
            }),
          );
        } catch (error) {
          if (isCurrent(item)) {
            throw error;
          }
        }
        assertActive();
        isCurrent(item);
      }
      liveItems = prepared.filter(isCurrent);
      if (liveItems.length === 0) {
        return;
      }
      if (params.beforeSubmit) {
        await params.beforeSubmit(liveItems);
        assertActive();
        liveItems = liveItems.filter(isCurrent);
        if (liveItems.length === 0) {
          return;
        }
      }
      const withCurrent =
        params.withPreparedCurrent && liveItems.some((item) => item.preparation)
          ? (write: () => void) =>
              params.withPreparedCurrent!(
                write,
                liveItems.flatMap((item) =>
                  item.preparation
                    ? [
                        {
                          ...item.preparation,
                          onRefused: (error: unknown) => {
                            rejectItem(item, error);
                            return "discarded" as const;
                          },
                        },
                      ]
                    : [],
                ),
              )
          : params.withCurrent;
      const execId =
        liveItems.length === 1 && liveItems[0]?.onExecResultConsumed
          ? liveItems[0].userTurnTranscriptRecorder?.message?.idempotencyKey
          : undefined;
      clientUserMessageId = execId ?? `openclaw:${params.turnId}:steer:${++batchSequence}`;
      if (!withCurrent) {
        dispatchedBatches.set(clientUserMessageId, liveItems);
      }
      let fitNotes = liveItems.some((item) => item.prepared.attachmentNote);
      const request: CodexAppServerRequestParams<"turn/steer"> & { clientUserMessageId: string } = {
        threadId: params.threadId,
        expectedTurnId: params.turnId,
        input: [],
        clientUserMessageId,
      };
      requested = true;
      await params.client.request("turn/steer", request, {
        timeoutMs: params.requestTimeoutMs,
        signal: params.signal,
        ...(withCurrent ? { withCurrent } : {}),
        onIngressRejected: () => removeDispatchedBatch(request.clientUserMessageId),
        assertCurrent: () => {
          assertActive();
          liveItems = liveItems.filter(isCurrent);
          request.input = liveItems.flatMap((item) => {
            item.submittedInput ??= item.prepared.buildInput();
            return item.submittedInput;
          });
          if (fitNotes) {
            fitNotes = false;
            let remaining = CODEX_TURN_START_TEXT_INPUT_MAX_CHARS;
            for (const part of request.input) {
              if (part.type === "text") {
                remaining -= countTextCodePoints(part.text);
              }
            }
            for (const item of liveItems) {
              const note = item.prepared.attachmentNote;
              const first = item.submittedInput?.[0];
              if (note && first?.type === "text") {
                const chars = countTextCodePoints(note) + 2;
                if (chars <= remaining) {
                  first.text += `\n\n${note}`;
                  remaining -= chars;
                }
              }
            }
          }
          dispatchedBatches.set(request.clientUserMessageId, liveItems);
          if (liveItems.length === 0) {
            skippedRevokedBatch = true;
            throw new Error("Codex steering batch has no authorized inputs");
          }
        },
      });
      for (const item of liveItems) {
        acceptItem(item);
        if (item.waitForTranscriptCommit === false) {
          item.resolve();
        }
      }
      const batchId = clientUserMessageId;
      if (
        dispatchedBatches.has(batchId) &&
        liveItems.some((item) => item.waitForTranscriptCommit !== false)
      ) {
        const timer = setTimeout(() => {
          confirmationTimers.delete(batchId);
          const error = new CodexSteeringAcceptedUnconfirmedError(
            "Codex accepted steering but did not confirm transcript consumption",
            { cause: new Error("Codex steering transcript consumption confirmation timed out") },
          );
          for (const item of dispatchedBatches.get(batchId) ?? []) {
            if (item.waitForTranscriptCommit !== false) {
              item.reject(error);
            }
          }
        }, params.requestTimeoutMs);
        timer.unref?.();
        confirmationTimers.set(batchId, timer);
      }
    } catch (error) {
      if (clientUserMessageId) {
        removeDispatchedBatch(clientUserMessageId);
      }
      if (skippedRevokedBatch) {
        return;
      }
      const acceptedUnconfirmed =
        clientUserMessageId !== undefined &&
        (isCodexAppServerIndeterminateRequestCancellationError(error) ||
          isCodexAppServerIndeterminateTransportError(error));
      if (acceptedUnconfirmed) {
        for (const item of liveItems) {
          acceptItem(item);
        }
      }
      for (const item of items) {
        rejectItem(item, error);
      }
      if (
        items.length === 1 &&
        items[0]?.onExecResultConsumed &&
        (!requested ||
          acceptedUnconfirmed ||
          error instanceof CodexAppServerScopedRequestRejectedError ||
          isCodexAppServerPrewriteRequestCancellationError(error) ||
          isCodexAppServerOverloadError(error))
      ) {
        return;
      }
      throw error;
    }
  };

  const flushBatch = (): Promise<void> => {
    clearBatchTimer();
    const items = batchedMessages;
    batchedMessages = [];
    if (items.length === 0) {
      return sendChain;
    }
    const send = sendChain.then(() => sendBatch(items));
    sendChain = send;
    void send.catch((error: unknown) => {
      for (const item of items) {
        rejectItem(item, error);
      }
      embeddedAgentLog.debug("codex app-server queued steer failed", { error });
    });
    return send;
  };

  params.signal.addEventListener("abort", abortQueue, { once: true });
  if (params.signal.aborted) {
    abortQueue();
  }

  return {
    async queue(
      text: string,
      options?: CodexSteeringQueueOptions,
      assertCurrent: () => void = () => {},
      preparation?: CodexSteeringPreparation,
    ) {
      try {
        assertActive();
        assertCurrent();
      } catch (error) {
        options?.onQueueAccepted?.(false);
        options?.onQueueSettled?.();
        throw error;
      }
      const { promise: delivery, resolve, reject } = createDeferred<void>();
      const item: PendingSteerMessage = {
        ...options,
        assertCurrent,
        preparation,
        acceptance: "open",
        text,
        resolve,
        reject,
      };
      pendingMessages.add(item);
      if (item.onExecResultConsumed && batchedMessages.length) {
        void flushBatch();
      }
      batchedMessages.push(item);
      clearBatchTimer();
      const debounceMs = normalizeCodexSteerDebounceMs(options?.debounceMs);
      if (item.onExecResultConsumed || debounceMs === 0) {
        void flushBatch();
      } else {
        batchTimer = setTimeout(() => {
          batchTimer = undefined;
          void flushBatch();
        }, debounceMs);
      }
      return await delivery;
    },
    confirmConsumed(clientUserMessageId: string, onNewInput?: () => void) {
      const batch = dispatchedBatches.get(clientUserMessageId);
      if (!batch) {
        return false;
      }
      removeDispatchedBatch(clientUserMessageId);
      clearTimeout(confirmationTimers.get(clientUserMessageId));
      confirmationTimers.delete(clientUserMessageId);
      if (batch.some(requiresAnswer)) {
        onNewInput?.();
      }
      params.onConsumed?.(batch);
      for (const item of batch) {
        if (requiresAnswer(item)) {
          resolveItem(item);
        } else {
          acceptItem(item);
          awaitingInference.add(item);
        }
      }
      return true;
    },
    confirmInference() {
      for (const item of awaitingInference) {
        resolveItem(item);
      }
      awaitingInference.clear();
    },
    hasSubmittedInputRequiringAnswer: () =>
      acceptedInputRequiresAnswer ||
      [...dispatchedBatches.values()].some((batch) => batch.some(requiresAnswer)),
    getAcceptedMessages: () => acceptedMessages.slice(),
    sealAdmission: sealQueueAdmission,
    drainBeforeCancel() {
      sealQueueAdmission();
      if (closedError || dispatchedBatches.size === 0) {
        cancelQueue();
        return undefined;
      }
      terminalDrain ??= createDeferred<void>();
      return raceWithTimeout(terminalDrain.promise, CODEX_STEER_TERMINAL_DRAIN_MS, () => {}, {
        ref: false,
      }).then(cancelQueue);
    },
    cancel: cancelQueue,
  };
}

function normalizeCodexSteerDebounceMs(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : CODEX_STEER_ALL_DEBOUNCE_MS;
}
