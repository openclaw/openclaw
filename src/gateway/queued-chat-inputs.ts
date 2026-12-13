import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { captureOwedRequesterTarget, wakeOwedExec } from "../agents/bash-tools.exec-notify.js";
import { readMessageClientSources } from "../chat/message-client-source.js";
import { readTranscriptSenderIdentity } from "../chat/sender-identity.js";
import { appendSessionTranscriptReport } from "../config/sessions/session-accessor.js";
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
import { runWithoutOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context-store.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../process/gateway-work-admission.js";
import { chatRef } from "../sessions/chat-ref.js";
import { formatSessionsSendDeliveryFailureNotice } from "../sessions/sessions-send-failure-notice.js";
import { MEDIA_ONLY_USER_TEXT } from "../sessions/user-turn-media.js";
import { resolvePendingInputEndCause } from "../sessions/user-turn-transcript-processing.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import { getResidentUserProfileDisplay } from "../state/user-profile-list.js";
import { isBrowserCopilotClient } from "../utils/message-channel.js";
import { decodeQueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { restoreGatewayQueuedOperatorRecovery } from "./operator-run-recovery.js";
import { queuedChatInputAdmission } from "./queued-chat-input-admission.js";
import { dispatchGatewayRequestInProcess } from "./server-in-process-dispatch.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

type Target = { agentId: string; storePath: string; sessionKey: string; sessionId: string };

const RESTART_CANCELLED_SEND_NOTICE_SOURCE = "restart-cancelled-sessions-send";

async function failQueuedInput(
  context: GatewayRequestContext,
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
  await noticeCancelledSessionsSend(context, target, row);
}

/**
 * The sender's reply watcher died with the old process, so a sessions_send message ended here
 * would otherwise look delivered. Its session gets the same failure notice a failed live send gets.
 */
async function noticeCancelledSessionsSend(
  context: GatewayRequestContext,
  target: Target,
  row: SessionPendingInputRow,
) {
  const provenance = parseSessionPendingInputMessage(row.message_json).provenance;
  if (provenance?.kind !== "inter_session" || provenance.sourceTool !== "sessions_send") {
    return;
  }
  const senderKey = provenance.sourceSessionKey;
  if (!senderKey) {
    return;
  }
  try {
    const sender = await loadGatewaySessionEntryReadOnlyInWorker({
      cfg: context.getRuntimeConfig(),
      key: senderKey,
    });
    const sessionId = sender.entry?.sessionId;
    if (!sessionId) {
      return;
    }
    const content = formatSessionsSendDeliveryFailureNotice({
      displayKey: target.sessionKey,
      error: "the Gateway restarted while the message was queued",
    });
    const result = await runWithoutOwnedSessionTranscriptWrites(() =>
      appendSessionTranscriptReport(
        {
          agentId: sender.agentId,
          sessionKey: sender.canonicalKey,
          storePath: sender.storePath,
          sessionId,
        },
        {
          kind: "custom",
          customTypes: ["openclaw.system-note"],
          // A repeated recovery pass names the same input; do not post it twice.
          selectReport: (latest) =>
            isRecord(latest?.details) &&
            latest.details.source === RESTART_CANCELLED_SEND_NOTICE_SOURCE &&
            latest.details.runId === row.run_id
              ? undefined
              : {
                  customType: "openclaw.system-note",
                  content,
                  display: true,
                  details: { source: RESTART_CANCELLED_SEND_NOTICE_SOURCE, runId: row.run_id },
                },
        },
      ),
    );
    if (!result.ok) {
      throw new Error(result.error.code);
    }
  } catch (error) {
    // The cancellation stands; a sender that cannot be reached keeps only this log line.
    context.logGateway.warn(
      `Queued sessions_send ${row.run_id} sender notice was not recorded: ${String(error)}`,
    );
  }
}

type QueuedInputReplayFailure = { error: unknown };
type DeferredQueuedInputReplay = QueuedInputReplayFailure & { resume: () => Promise<void> };

/** Re-admit durable FIFO rows; only a committed transcript append consumes them. */
export async function continueSessionQueuedInputs(
  context: GatewayRequestContext,
  target: Target,
  options: {
    signal: AbortSignal;
    assertCurrent: () => void;
    /** Ends every row with this cause instead of replaying it. */
    endCause?: SessionPendingInputEndCause;
    /** A recovered source owner, rather than human chat, resumes this exact input. */
    ownsInput?: (row: SessionPendingInputRow) => boolean;
  },
): Promise<DeferredQueuedInputReplay | undefined> {
  const assertCurrent = () => {
    options.signal.throwIfAborted();
    options.assertCurrent();
  };
  const admit = async (row: SessionPendingInputRow) => {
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
      // A failed atomic output retirement remains queued for recovery; never fall through
      // to the ordinary refusal path, which could discard the owed bytes.
      await retireLegacyOwedOutput(target, row, assertCurrent);
      return undefined;
    }
    if (options.endCause) {
      await failQueuedInput(context, target, row, assertCurrent, options.endCause);
      return undefined;
    }
    let admitted: Awaited<ReturnType<typeof restoreGatewayQueuedOperatorRecovery>> | undefined;
    let dispatchAttempted = false;
    try {
      if (owedKind && typeof owedText === "string") {
        // A result owed to this chat wakes its turn from the stored row; that turn appends it once.
        // Like the live wake, one failed attempt gets one retry from the stored row. The wake runs
        // as the requester whose turn started the command, admitted again from its recorded
        // source. A legacy row without custody cannot borrow the session principal.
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
          // The admission is held until the last attempt settles, so the retry keeps it too.
          void wakeOwedExec(owed, { expectedTarget: requester.target }, undefined, 1).finally(() =>
            requester.release(),
          );
        });
        return undefined;
      }
      if (message["__openclaw"]?.activeSteer) {
        // Native delivery may have succeeded before a crash. Never replay into any run.
        await failQueuedInput(context, target, row, assertCurrent, "restart-unrecoverable");
        return undefined;
      }
      const sender = readTranscriptSenderIdentity(message["__openclaw"]?.senderIdentity);
      // A paired browser's process-local tab/profile capability cannot survive restart.
      if (readMessageClientSources(message).some(isBrowserCopilotClient)) {
        throw new Error("Browser-bound queued input requires a fresh browser send");
      }
      if (options.ownsInput?.(row)) {
        return undefined;
      }
      if (sender?.type !== "profile") {
        throw new Error("Queued input sender has no current human principal");
      }
      if (!row.origin_source_json) {
        throw new Error("Queued input has no original operator source; submit a new request.");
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
      // Before dispatch, an unclassified failure means the stored source cannot be restored.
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
      await failQueuedInput(context, target, row, assertCurrent, endCause);
    } finally {
      admitted?.release();
    }
    return undefined;
  };
  // History pages are bounded newest-first; admit the older page before this one.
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
      const deferred = await admit(row);
      if (deferred) {
        return deferred;
      }
    }
    return undefined;
  };
  const deferred = await continuePage();
  if (!deferred) {
    return undefined;
  }
  let flight: Promise<void> | undefined;
  return {
    error: deferred.error,
    resume: () => {
      flight ??= runWithGatewayIndependentRootWorkAdmission(
        () =>
          withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, async () => {
            const remaining = await continuePage();
            if (remaining) {
              throw remaining.error;
            }
          }),
        "startup:queued-input-resume",
        options.signal,
      ).finally(() => {
        flight = undefined;
      });
      return flight;
    },
  };
}
