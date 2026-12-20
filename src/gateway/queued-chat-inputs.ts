import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { captureOwedRequesterTarget, wakeOwedExec } from "../agents/bash-tools.exec-notify.js";
import { readMessageClientSources } from "../chat/message-client-source.js";
import { readTranscriptSenderIdentity } from "../chat/sender-identity.js";
import type { SessionPendingInputEndCause } from "../config/sessions/session-pending-input-end-cause.types.js";
import { readSessionQueuedInputPage } from "../config/sessions/session-pending-input-history.js";
import { retireLegacyOwedOutput } from "../config/sessions/session-pending-input-legacy-output.js";
import { preparePendingInputStore } from "../config/sessions/session-pending-input-store.js";
import {
  isOwedExecOutputForRetirement,
  isMissingOwedExecRequester,
  parseSessionPendingInputMessage,
  readOwedKind,
} from "../config/sessions/session-pending-input-value.js";
import type { SessionPendingInputRow } from "../config/sessions/session-pending-input.types.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { retryAsync } from "../infra/retry.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../process/gateway-work-admission.js";
import { chatRef } from "../sessions/chat-ref.js";
import { MEDIA_ONLY_USER_TEXT } from "../sessions/user-turn-media.js";
import { resolvePendingInputEndCause } from "../sessions/user-turn-transcript-processing.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { withAgentInputRecovery } from "../state/agent-database-preparation-context.js";
import { getResidentUserProfileDisplay } from "../state/user-profile-list.js";
import { isBrowserCopilotClient } from "../utils/message-channel.js";
import { decodeQueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { restoreGatewayQueuedOperatorRecovery } from "./operator-run-recovery.js";
import { queuedChatInputAdmission } from "./queued-chat-input-admission.js";
import { dispatchGatewayRequestInProcess } from "./server-in-process-dispatch.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";

type Target = { agentId: string; storePath: string; sessionKey: string; sessionId: string };

async function failQueuedInput(
  target: Target,
  row: SessionPendingInputRow,
  assertCurrent: () => void,
  endCause: SessionPendingInputEndCause,
) {
  const store = await preparePendingInputStore(target, assertCurrent);
  try {
    await store.mutate(
      {
        kind: "finish",
        sessionKey: target.sessionKey,
        sessionId: target.sessionId,
        idempotencyKey: row.idempotency_key,
        runId: row.run_id,
        requestHash: row.request_hash,
        lifecycleGeneration: row.lifecycle_generation,
        inputId: row.input_id,
        disposition: "cancelled",
        endCause,
      },
      assertCurrent,
    );
  } finally {
    await store.release();
  }
}

type QueuedInputReplayFailure = { error: unknown };
type DeferredQueuedInputReplay = QueuedInputReplayFailure & { resume: () => Promise<void> };

export async function continueSessionQueuedInputs(
  context: GatewayRequestContext,
  target: Target,
  options: {
    signal: AbortSignal;
    assertCurrent: () => void;
    endCause?: SessionPendingInputEndCause;
    physicalAgentId?: string;
    acquireAdmission?: () => Promise<() => void>;
    onPending?: (
      pending: Promise<DeferredQueuedInputReplay | undefined>,
      savedChat?: Promise<void>,
    ) => void;
    ownsInput?: (row: SessionPendingInputRow) => boolean;
  },
): Promise<DeferredQueuedInputReplay | undefined> {
  const assertCurrent = () => {
    options.signal.throwIfAborted();
    options.assertCurrent();
  };
  const waiting: Array<
    Pick<SessionPendingInputRow, "seq" | "input_id" | "run_id"> & { needsWake: boolean }
  > = [];
  let wake: Promise<void> | undefined;
  let savedChat: { through: number; ready: Deferred } | undefined;
  let through = -1;
  let scanned = false;
  let draining = false;
  const deferInput = (row: SessionPendingInputRow, needsWake: boolean) => {
    waiting.push({ seq: row.seq, input_id: row.input_id, run_id: row.run_id, needsWake });
    if (!needsWake) {
      savedChat = { through: row.seq, ready: savedChat?.ready ?? createDeferredCore() };
    }
  };
  const admit = async (row: SessionPendingInputRow, delayed = false) => {
    assertCurrent();
    const message = parseSessionPendingInputMessage(row.message_json);
    const owedKind = readOwedKind(row.message_json);
    const owedText = message.content;
    const originFacts = asOptionalRecord(asOptionalRecord(message)?.originFacts);
    const owedSource = originFacts?.operatorSource;
    if (
      isOwedExecOutputForRetirement(message) &&
      typeof owedText === "string" &&
      isMissingOwedExecRequester(owedSource) &&
      row.origin_source_json === null &&
      (options.endCause === undefined || options.endCause === "restart-unrecoverable")
    ) {
      await retireLegacyOwedOutput(target, row, assertCurrent);
      return undefined;
    }
    if (options.endCause) {
      await failQueuedInput(target, row, assertCurrent, options.endCause);
      return undefined;
    }
    let admitted: Awaited<ReturnType<typeof restoreGatewayQueuedOperatorRecovery>> | undefined;
    let dispatchAttempted = false;
    try {
      if (owedKind && typeof owedText === "string") {
        if (!delayed && (waiting.length || wake)) {
          deferInput(row, true);
          return undefined;
        }
        const source = owedSource;
        const owed = {
          id: row.idempotency_key,
          to: chatRef(target),
          kind: owedKind,
          text: owedText,
          originFacts: { sourceRunId: normalizeOptionalString(originFacts?.sourceRunId) },
        };
        await withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, async () => {
          const requester = await captureOwedRequesterTarget(
            owed.to,
            source,
            context,
            assertCurrent,
          );
          const adopted = createDeferredCore();
          const deliver = async () => {
            try {
              assertCurrent();
              await wakeOwedExec(
                owed,
                { expectedTarget: requester.target, onAdopted: () => adopted.resolve() },
                undefined,
                1,
              );
            } finally {
              requester.release();
            }
          };
          const settled = deliver().catch(() => {
            if (!options.signal.aborted) {
              context.logGateway.warn("Could not deliver a saved command result after restart.");
            }
          });
          wake = Promise.race([adopted.promise, settled]);
        });
        return undefined;
      }
      if (message["__openclaw"]?.activeSteer) {
        await failQueuedInput(target, row, assertCurrent, "restart-unrecoverable");
        return undefined;
      }
      const sender = readTranscriptSenderIdentity(message["__openclaw"]?.senderIdentity);
      if (readMessageClientSources(message).some(isBrowserCopilotClient)) {
        throw new Error("Browser-bound queued input requires a fresh browser send");
      }
      if (options.ownsInput?.(row)) {
        return undefined;
      }
      if (
        message.provenance?.kind === "inter_session" &&
        message.provenance.sourceTool === "subagent_settle"
      ) {
        throw new Error("Queued helper result requires its original delivery owner");
      }
      if (sender?.type !== "profile") {
        throw new Error("Queued input sender has no current human principal");
      }
      if (!row.origin_source_json) {
        throw new Error("Queued input has no original operator source; submit a new request.");
      }
      if (!delayed && waiting.length) {
        deferInput(row, false);
        return undefined;
      }
      admitted = await restoreGatewayQueuedOperatorRecovery({
        agentId: target.agentId,
        context,
        source: decodeQueuedOperatorRecoverySource(JSON.parse(row.origin_source_json)),
        assertCurrent,
      });
      const { authority } = admitted;
      if (authority.profileId !== sender.id) {
        throw new Error("Queued input operator source does not match its sender.");
      }
      const profile = getResidentUserProfileDisplay(authority.profileId);
      const client = createSyntheticPluginRuntimeClient({
        authenticatedUserProfile: admitted.authenticatedUserProfile,
        operatorRoleActor: { kind: "operator", profileId: authority.profileId },
        operatorRunAuthority: authority,
        scopes: [...authority.scopes],
      });
      let execution: Promise<void> | undefined;
      try {
        dispatchAttempted = true;
        await queuedChatInputAdmission.run(
          {
            target: {
              ...target,
              inputId: row.input_id,
              runId: row.run_id,
              message,
              requestHash: row.request_hash,
            },
            requestFingerprint: row.request_hash.startsWith("request:")
              ? row.request_hash.slice(8)
              : row.request_hash,
            operatorAuthority: authority,
            requesterProfile: {
              id: authority.profileId,
              displayName: profile.displayName,
              isCurrent: () => true,
            },
          },
          () =>
            dispatchGatewayRequestInProcess(
              "chat.send",
              {
                agentId: target.agentId,
                sessionKey: target.sessionKey,
                sessionId: target.sessionId,
                idempotencyKey: row.run_id,
                deliver: message["__openclaw"]?.chatSendDelivery?.deliver,
                originatingChannel: message["__openclaw"]?.chatSendDelivery?.originatingChannel,
                originatingTo: message["__openclaw"]?.chatSendDelivery?.originatingTo,
                originatingAccountId: message["__openclaw"]?.chatSendDelivery?.originatingAccountId,
                originatingThreadId: message["__openclaw"]?.chatSendDelivery?.originatingThreadId,
                thinking: message["__openclaw"]?.chatSendRuntime?.thinking,
                fastMode: message["__openclaw"]?.chatSendRuntime?.fastMode,
                fastAutoOnSeconds: message["__openclaw"]?.chatSendRuntime?.fastAutoOnSeconds,
                timeoutMs: message["__openclaw"]?.chatSendRuntime?.timeoutMs,
                replyToId: normalizeOptionalString(message["__openclaw"]?.replyToId),
                message:
                  extractTextFromChatContent(message.content, { joinWith: "\n" }) ||
                  MEDIA_ONLY_USER_TEXT,
                ...(message["__openclaw"]?.suppressCommandInterpretation === true
                  ? { suppressCommandInterpretation: true }
                  : {}),
                ...(message["__openclaw"]?.widgetPrompt === true ? { widgetPrompt: true } : {}),
                queueMode: "followup",
              },
              {
                context,
                client,
                signal: options.signal,
                onExecution: (pending) => {
                  execution = pending;
                },
              },
            ),
        );
      } finally {
        const release = admitted.release;
        if (execution) {
          void execution.then(release, release);
          admitted = undefined;
        }
      }
    } catch (error) {
      assertCurrent();
      const endCause = resolvePendingInputEndCause(
        undefined,
        error,
        dispatchAttempted ? "failed" : "restart-unrecoverable",
      );
      if (endCause === undefined) {
        context.logGateway.warn(
          `Queued input ${row.run_id} is waiting for restart authority: ${String(error)}`,
        );
        return { error };
      }
      context.logGateway.warn(
        `Queued input ${row.run_id} was not sent after restart: ${String(error)}`,
      );
      await failQueuedInput(target, row, assertCurrent, endCause);
    } finally {
      admitted?.release();
    }
    return undefined;
  };
  const continuePage = async (before?: number): Promise<QueuedInputReplayFailure | undefined> => {
    assertCurrent();
    const page = await readSessionQueuedInputPage(target, {
      before,
    });
    if (page.nextBefore !== undefined) {
      const deferred = await continuePage(page.nextBefore);
      if (deferred) {
        return deferred;
      }
    }
    for (const row of page.rows.toReversed()) {
      if (row.seq <= through) {
        continue;
      }
      const deferred = await admit(row);
      if (deferred) {
        return deferred;
      }
      through = row.seq;
    }
    return undefined;
  };
  const dispatchNext = async () => {
    const next = waiting[0];
    if (!next) {
      return undefined;
    }
    const page = await retryAsync(
      () => {
        assertCurrent();
        return readSessionQueuedInputPage(target, { id: next.input_id });
      },
      {
        attempts: 2,
        shouldRetry: () => !options.signal.aborted,
        sleep: (ms) => sleepWithAbort(ms, options.signal, { ref: false }),
      },
    );
    const [row] = page.rows;
    if (row?.seq === next.seq && row.input_id === next.input_id && row.run_id === next.run_id) {
      const failure = await admit(row, true);
      if (failure) {
        return failure;
      }
    }
    waiting.shift();
    if (next.seq === savedChat?.through) {
      savedChat.ready.resolve();
      savedChat = undefined;
    }
    return undefined;
  };
  const run = <T>(work: () => Promise<T>) =>
    runWithGatewayIndependentRootWorkAdmission(
      async () => {
        const release = await options.acquireAdmission?.();
        try {
          assertCurrent();
          return await withAgentInputRecovery(
            context.agentDatabaseStartup,
            options.physicalAgentId ?? target.agentId,
            () => withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, work),
          );
        } finally {
          release?.();
        }
      },
      "startup:queued-input-resume",
      options.signal,
    );
  const drain = async (): Promise<DeferredQueuedInputReplay | undefined> => {
    draining = true;
    try {
      while (waiting.length) {
        if (wake && waiting[0]?.needsWake) {
          await racePromiseWithAbortSignal(wake, options.signal);
          wake = undefined;
        }
        const failure = await run(dispatchNext);
        if (failure) {
          return { ...failure, resume };
        }
      }
    } catch (error) {
      if (!options.signal.aborted) {
        context.logGateway.warn("Saved command results are waiting for restart recovery.");
        return { error, resume };
      }
    } finally {
      draining = false;
    }
    return undefined;
  };
  const advance = async () => {
    if (!draining && waiting.length && !(wake && waiting[0]?.needsWake)) {
      const failure = await dispatchNext();
      if (failure) {
        return failure;
      }
    }
    try {
      const failure = scanned ? undefined : await continuePage();
      scanned = !failure;
      return failure;
    } finally {
      if (!draining && waiting.length && !options.signal.aborted) {
        const pending = drain();
        options.onPending?.(pending, savedChat?.ready.promise);
      }
    }
  };
  let flight: Promise<void> | undefined;
  function resume() {
    flight ??= run(async () => {
      const remaining = await advance();
      if (remaining) {
        throw remaining.error;
      }
    }).finally(() => {
      flight = undefined;
    });
    return flight;
  }
  const deferred = await advance();
  return deferred && { ...deferred, resume };
}
