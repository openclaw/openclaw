import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import { captureOwedRequesterTarget, wakeOwedExec } from "../agents/bash-tools.exec-notify.js";
import type { ScriptWakeOrigin } from "../auto-reply/reply/session-event-contract.js";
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
import { preparePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import { resolveCronJobConfigRevision } from "../cron/config-revision.js";
import { resolveCronStoredDeliveryContext } from "../cron/delivery-context.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { classifyGatewayStorageFailure } from "../infra/sqlite-error-diagnostics.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../process/gateway-work-admission.js";
import { chatRef } from "../sessions/chat-ref.js";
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

type QueuedInputReplayFailure = { error: unknown; retryScriptWake: boolean };
type DeferredQueuedInputReplay = QueuedInputReplayFailure & {
  resume: () => Promise<void>;
  shouldRetry: (error: unknown) => boolean;
};

async function readScriptWakeJob(
  context: GatewayRequestContext,
  jobId: string,
): Promise<
  { job: Awaited<ReturnType<GatewayRequestContext["cron"]["readJob"]>> } | QueuedInputReplayFailure
> {
  try {
    return { job: await context.cron.readJob(jobId) };
  } catch (error) {
    return scriptWakeReadFailure(context, error);
  }
}

function scriptWakeReadFailure(context: GatewayRequestContext, error: unknown) {
  const failure = classifyGatewayStorageFailure(error);
  context.logGateway.warn(`Unable to check a queued automation follow-up: ${String(error)}`);
  return {
    error,
    retryScriptWake:
      failure === "SQLITE_BUSY" ||
      failure === "SQLITE_LOCKED" ||
      failure === "unavailable" ||
      (error instanceof WorkerTaskError &&
        (error.code === "timeout" || error.code === "overloaded")),
  };
}

function readScriptWakeOrigin(
  row: SessionPendingInputRow,
  message: ReturnType<typeof parseSessionPendingInputMessage>,
): ScriptWakeOrigin | undefined {
  if (
    message.provenance?.kind !== "internal_system" ||
    message.provenance.sourceTool !== "cron" ||
    !row.origin_source_json
  ) {
    return undefined;
  }
  const origin = asOptionalRecord(JSON.parse(row.origin_source_json));
  if (
    origin?.kind !== "script-wake" ||
    typeof origin.jobId !== "string" ||
    typeof origin.jobRevision !== "string" ||
    typeof origin.policy !== "string"
  ) {
    return undefined;
  }
  const grant = asOptionalRecord(origin.gatewayAccessGrant);
  if (
    origin.gatewayAccessGrant !== undefined &&
    (typeof grant?.pluginId !== "string" ||
      typeof grant.grantId !== "string" ||
      !grant.pluginId ||
      !grant.grantId)
  ) {
    throw new Error("The automation follow-up has an invalid saved access grant.");
  }
  return {
    kind: "script-wake",
    jobId: origin.jobId,
    jobRevision: origin.jobRevision,
    policy: origin.policy,
    ...(typeof grant?.pluginId === "string" && typeof grant.grantId === "string"
      ? { gatewayAccessGrant: { pluginId: grant.pluginId, grantId: grant.grantId } }
      : {}),
  };
}

async function recoverScriptWake(
  context: GatewayRequestContext,
  target: Target,
  row: SessionPendingInputRow,
  origin: ScriptWakeOrigin,
  text: string,
  signal: AbortSignal,
  assertCurrent: () => void,
): Promise<QueuedInputReplayFailure | undefined> {
  const lookup = await readScriptWakeJob(context, origin.jobId);
  assertCurrent();
  if ("error" in lookup) {
    return lookup;
  }
  const { job } = lookup;
  if (!job || job.payload.kind !== "script") {
    throw new Error("The automation for this follow-up changed or no longer exists.");
  }
  const { captureCronJobTurnTarget } = await import("./cron-job-turn-target.js");
  let expectedTarget: Awaited<ReturnType<typeof captureCronJobTurnTarget>>;
  try {
    expectedTarget = await captureCronJobTurnTarget({
      job,
      context,
      agentId: target.agentId,
      sessionKey: target.sessionKey,
      purpose: "followup",
    });
  } catch (error) {
    assertCurrent();
    const failure = scriptWakeReadFailure(context, error);
    if (failure.retryScriptWake) {
      return failure;
    }
    throw error;
  }
  assertCurrent();
  if (
    expectedTarget.retainedScriptWake?.jobRevision !== origin.jobRevision ||
    expectedTarget.sessionId !== target.sessionId ||
    expectedTarget.sessionKey !== target.sessionKey
  ) {
    throw new Error("The automation or its original conversation changed.");
  }
  if (expectedTarget.storePath !== target.storePath) {
    const [capturedStore, queuedStore] = await Promise.all([
      preparePhysicalSessionStorePath(expectedTarget),
      preparePhysicalSessionStorePath(target),
    ]);
    assertCurrent();
    if (capturedStore !== queuedStore) {
      throw new Error("The automation's original conversation store changed.");
    }
  }
  let routeFailure: QueuedInputReplayFailure | undefined;
  const deliveryContext =
    expectedTarget.deliveryContext ??
    (await resolveCronStoredDeliveryContext({
      cfg: context.getRuntimeConfig(),
      agentId: target.agentId,
      sessionKey: target.sessionKey,
      onReadError: (error) => {
        routeFailure = scriptWakeReadFailure(context, error);
      },
    }));
  assertCurrent();
  if (routeFailure) {
    return routeFailure;
  }
  const { enqueueSessionEventForHost } =
    await import("../auto-reply/reply/session-event-handoff.js");
  const receipt = enqueueSessionEventForHost(text, {
    agentId: target.agentId,
    sessionKey: target.sessionKey,
    source: "cron",
    expectedTarget,
    deliveryContext,
    recoverScriptWake: { row, origin },
    assertCurrent,
    abortSignal: signal,
  });
  const result = await receipt.accepted;
  if (!result.ok) {
    throw result.cause ?? new Error(result.error);
  }
  return undefined;
}

export async function continueSessionQueuedInputs(
  context: GatewayRequestContext,
  target: Target,
  options: {
    signal: AbortSignal;
    assertCurrent: () => void;
    endCause?: SessionPendingInputEndCause;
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
      await retireLegacyOwedOutput(target, row, assertCurrent);
      return undefined;
    }
    if (options.endCause) {
      await failQueuedInput(target, row, assertCurrent, options.endCause);
      return undefined;
    }
    let admitted: Awaited<ReturnType<typeof restoreGatewayQueuedOperatorRecovery>> | undefined;
    let dispatchAttempted = false;
    let recoveringScriptWake = false;
    try {
      if (owedKind && typeof owedText === "string") {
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
          void wakeOwedExec(owed, { expectedTarget: requester.target }, undefined, 1).finally(() =>
            requester.release(),
          );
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
      const wake = readScriptWakeOrigin(row, message);
      if (wake) {
        const text =
          extractTextFromChatContent(message.content, {
            joinWith: "\n",
            normalizeText: (value) => value,
          }) || MEDIA_ONLY_USER_TEXT;
        recoveringScriptWake = true;
        return await withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, () =>
          recoverScriptWake(context, target, row, wake, text, options.signal, assertCurrent),
        );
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
        return {
          error,
          retryScriptWake: recoveringScriptWake && isOperatorAuthorityUnavailable(error),
        };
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
  const includeBlockedScriptWake = async (
    failure: QueuedInputReplayFailure,
    younger: readonly SessionPendingInputRow[],
  ) => {
    if (!failure.retryScriptWake && isOperatorAuthorityUnavailable(failure.error)) {
      for (const row of younger) {
        if (!row.origin_source_json || row.consumed_event_id != null || options.ownsInput?.(row)) {
          continue;
        }
        let wake: ScriptWakeOrigin | undefined;
        try {
          wake = readScriptWakeOrigin(row, parseSessionPendingInputMessage(row.message_json));
        } catch {
          continue;
        }
        if (wake) {
          const lookup = await readScriptWakeJob(context, wake.jobId);
          assertCurrent();
          if (
            "error" in lookup
              ? lookup.retryScriptWake
              : lookup.job?.payload.kind === "script" &&
                resolveCronJobConfigRevision(lookup.job) === wake.jobRevision
          ) {
            return { ...failure, retryScriptWake: true };
          }
        }
      }
    }
    return failure;
  };
  const continuePage = async (before?: number): Promise<QueuedInputReplayFailure | undefined> => {
    assertCurrent();
    const page = await readSessionQueuedInputPage(target, {
      before,
    });
    if (page.nextBefore !== undefined) {
      const deferred = await continuePage(page.nextBefore);
      if (deferred) {
        return includeBlockedScriptWake(deferred, page.rows);
      }
    }
    const rows = page.rows.toReversed();
    for (const [index, row] of rows.entries()) {
      const deferred = await admit(row);
      if (deferred) {
        return includeBlockedScriptWake(deferred, rows.slice(index + 1));
      }
    }
    return undefined;
  };
  let deferred = await continuePage();
  if (!deferred) {
    return undefined;
  }
  let flight: Promise<void> | undefined;
  return {
    error: deferred.error,
    get retryScriptWake() {
      return deferred?.retryScriptWake === true;
    },
    shouldRetry: (error) => deferred?.retryScriptWake === true && deferred.error === error,
    resume: () => {
      flight ??= runWithGatewayIndependentRootWorkAdmission(
        () =>
          withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, async () => {
            deferred = await continuePage();
            if (deferred) {
              throw deferred.error;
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
