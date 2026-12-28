import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import { captureOwedRequesterTarget, wakeOwedExec } from "../agents/bash-tools.exec-notify.js";
import type { ScriptWakeOrigin } from "../auto-reply/reply/session-event-contract.js";
import { readMessageClientSources } from "../chat/message-client-source.js";
import { readTranscriptSenderIdentity } from "../chat/sender-identity.js";
import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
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
import { preparePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import { matchesSessionTranscriptRef } from "../config/sessions/transcript-store-identity.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context-store.js";
import { resolveCronJobConfigRevision } from "../cron/config-revision.js";
import { resolveCronStoredDeliveryContext } from "../cron/delivery-context.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import {
  assertAgentRunLifecycleGenerationCurrent,
  getAgentEventLifecycleGeneration,
} from "../infra/agent-events.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { retryAsync } from "../infra/retry.js";
import {
  classifyGatewayStorageFailure,
  isSqliteLockError,
} from "../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-error.js";
import { isRecordedAudioFact, readPersistedMediaFacts } from "../media/media-facts.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../process/gateway-work-admission.js";
import { chatRef } from "../sessions/chat-ref.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { MEDIA_ONLY_USER_TEXT } from "../sessions/user-turn-media.js";
import { resolvePendingInputEndCause } from "../sessions/user-turn-transcript-processing.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withAgentInputRecovery } from "../state/agent-database-preparation-context.js";
import { getResidentUserProfileDisplay } from "../state/user-profile-list.js";
import { isBrowserCopilotClient } from "../utils/message-channel.js";
import { decodeQueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { restoreGatewayQueuedOperatorRecovery } from "./operator-run-recovery.js";
import { queuedChatInputAdmission } from "./queued-chat-input-admission.js";
import { dispatchGatewayRequestInProcess } from "./server-in-process-dispatch.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import { resolveGatewaySessionStoreTargetInWorker } from "./session-utils-store-worker.js";

type Target = { agentId: string; storePath: string; sessionKey: string; sessionId: string };

const UNDELIVERED_SEND_NOTICE_SOURCE = "restart-undelivered-send";

/** Tells the chat that sent a queued `sessions_send` message that the restart dropped it. */
export async function noticeUndeliveredSend(
  context: GatewayRequestContext,
  target: Pick<Target, "sessionKey" | "agentId">,
  send: {
    provenance?: InputProvenance;
    sourceAgentId?: string;
    inputId: string;
    runId: string;
    acceptedAt: number;
  },
  assertCurrent?: () => void,
) {
  const { provenance } = send;
  const sourceSessionKey = provenance?.sourceSessionKey;
  // An owner's request relayed through sessions_send is external_user and is not this chat's send.
  if (
    provenance?.kind !== "inter_session" ||
    provenance.sourceTool !== "sessions_send" ||
    !sourceSessionKey
  ) {
    return;
  }
  const cfg = context.getRuntimeConfig();
  const recipientKey =
    target.sessionKey === "global" && cfg.session?.scope === "global"
      ? resolveAgentMainSessionKey({ cfg, agentId: target.agentId })
      : target.sessionKey;
  const sender = await resolveGatewaySessionStoreTargetInWorker({
    cfg,
    key: sourceSessionKey,
    agentId: send.sourceAgentId,
    assertActive: assertCurrent,
    projection: "full",
  });
  const entry = sender.store[sender.canonicalKey];
  // A reset or /new keeps sessionId and createdAt but restarts sessionStartedAt; a missing value is not a new chat.
  if (
    !entry ||
    (entry.sessionStartedAt !== undefined && entry.sessionStartedAt > send.acceptedAt)
  ) {
    context.logGateway.warn(
      `Queued message ${send.runId} from ${sourceSessionKey} to ${target.sessionKey} was dropped at restart, and its sending chat no longer exists or was reset.`,
    );
    return;
  }
  const result = await runWithoutOwnedSessionTranscriptWrites(() =>
    appendSessionTranscriptReport(
      {
        agentId: sender.agentId,
        sessionKey: sender.canonicalKey,
        storePath: sender.readSource?.path ?? sender.storePath,
        sessionId: entry.sessionId,
      },
      {
        kind: "custom",
        customTypes: ["openclaw.system-note"],
        customRunId: send.inputId,
        selectReport: (earlier) =>
          earlier
            ? undefined
            : {
                customType: "openclaw.system-note",
                content: `OpenClaw did not deliver a message this chat sent to ${recipientKey} (runId ${send.runId}), because the Gateway restarted before it ran. Send it again if it is still needed.`,
                display: true,
                details: {
                  source: UNDELIVERED_SEND_NOTICE_SOURCE,
                  inputId: send.inputId,
                  runId: send.inputId,
                },
              },
      },
    ),
  );
  if (!result.ok) {
    throw new Error(`Undelivered message notice could not be appended: ${result.error.code}`);
  }
}

async function failQueuedInput(
  context: GatewayRequestContext,
  target: Target,
  row: SessionPendingInputRow,
  assertCurrent: () => void,
  endCause: SessionPendingInputEndCause,
  stop?: { replayGeneration: string; onTransaction: () => void },
) {
  // Other causes can follow a started dispatch or a stop, where "not delivered" may be untrue.
  if (endCause === "restart-unrecoverable") {
    await noticeUndeliveredSend(
      context,
      target,
      {
        provenance: parseSessionPendingInputMessage(row.message_json).provenance,
        inputId: row.input_id,
        runId: row.run_id,
        acceptedAt: row.accepted_at,
      },
      assertCurrent,
    ).catch((error: unknown) => {
      assertCurrent();
      context.logGateway.warn(
        `Could not tell the sender that queued message ${row.run_id} was dropped: ${String(error)}`,
      );
    });
  }
  const store = await preparePendingInputStore(target, assertCurrent);
  try {
    const receipt = await store.mutate(
      {
        kind: "finish",
        sessionKey: target.sessionKey,
        sessionId: target.sessionId,
        idempotencyKey: row.idempotency_key,
        runId: row.run_id,
        requestHash: row.request_hash,
        lifecycleGeneration: row.lifecycle_generation,
        replayGeneration: stop?.replayGeneration,
        inputId: row.input_id,
        disposition: "cancelled",
        endCause,
      },
      () => {
        stop?.onTransaction();
        assertCurrent();
      },
    );
    return receipt.withdrawnInputId === row.input_id;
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
    !matchesSessionTranscriptRef(expectedTarget, target.sessionKey, target.sessionId)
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
    physicalAgentId?: string;
    acquireAdmission?: () => Promise<() => void>;
    onPending?: (pending: Promise<DeferredQueuedInputReplay | undefined>) => void;
    ownsInput?: (row: SessionPendingInputRow) => boolean;
  },
): Promise<DeferredQueuedInputReplay | undefined> {
  const assertCurrent = () => {
    options.signal.throwIfAborted();
    options.assertCurrent();
  };
  // Only command results wait here. Everything else is dispatched in its saved order.
  const waiting: Array<Pick<SessionPendingInputRow, "seq" | "input_id" | "run_id">> = [];
  let firstResult: SessionPendingInputRow | undefined;
  let wake: Promise<void> | undefined;
  let through = -1;
  let scanned = false;
  let scanFailure: QueuedInputReplayFailure | undefined;
  let draining = false;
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
      await failQueuedInput(context, target, row, assertCurrent, options.endCause);
      return undefined;
    }
    let admitted: Awaited<ReturnType<typeof restoreGatewayQueuedOperatorRecovery>> | undefined;
    let dispatchAttempted = false;
    let awaitingAdmission = true;
    let recoveringScriptWake = false;
    try {
      if (owedKind && typeof owedText === "string") {
        // Scan first, so a command result that cannot start never holds up a person's message.
        if (!delayed) {
          if (!waiting.length) {
            firstResult = row;
          }
          waiting.push({ seq: row.seq, input_id: row.input_id, run_id: row.run_id });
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
      if (
        message["__openclaw"]?.activeSteer ||
        (!message["__openclaw"]?.chatSendRuntime?.recordingRevision &&
          readPersistedMediaFacts(message)?.some(isRecordedAudioFact))
      ) {
        await failQueuedInput(context, target, row, assertCurrent, "restart-unrecoverable");
        return undefined;
      }
      const sender = readTranscriptSenderIdentity(message["__openclaw"]?.senderIdentity);
      if (readMessageClientSources(message).some(isBrowserCopilotClient)) {
        throw new Error("Browser-bound queued input requires a fresh browser send");
      }
      if (options.ownsInput?.(row)) {
        return undefined;
      }
      const scriptWake = readScriptWakeOrigin(row, message);
      if (scriptWake) {
        const text =
          extractTextFromChatContent(message.content, {
            joinWith: "\n",
            normalizeText: (value) => value,
          }) || MEDIA_ONLY_USER_TEXT;
        recoveringScriptWake = true;
        return await withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, () =>
          recoverScriptWake(context, target, row, scriptWake, text, options.signal, assertCurrent),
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
      // A person's message never waits for older command results: each of those can take a turn.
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
        const replayGeneration = getAgentEventLifecycleGeneration();
        await queuedChatInputAdmission.run(
          {
            target: {
              ...target,
              inputId: row.input_id,
              runId: row.run_id,
              message,
              requestHash: row.request_hash,
            },
            stopQueuedInput: async (assertStopCurrent) => {
              let entered = false;
              const withdraw = () =>
                failQueuedInput(
                  context,
                  target,
                  row,
                  () => {
                    assertCurrent();
                    assertAgentRunLifecycleGenerationCurrent(replayGeneration);
                    assertStopCurrent();
                  },
                  "user-stop",
                  {
                    replayGeneration,
                    onTransaction: () => {
                      entered = true;
                    },
                  },
                );
              try {
                return await withdraw();
              } catch (error) {
                if (entered || hasSqliteWorkerOutcomeUnknown(error) || !isSqliteLockError(error)) {
                  throw error;
                }
                return withdraw();
              }
            },
            onAdmitted: () => {
              awaitingAdmission = false;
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
        awaitingAdmission && !recoveringScriptWake && !owedKind,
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
      await failQueuedInput(context, target, row, assertCurrent, endCause);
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
        let scriptWake: ScriptWakeOrigin | undefined;
        try {
          scriptWake = readScriptWakeOrigin(row, parseSessionPendingInputMessage(row.message_json));
        } catch {
          continue;
        }
        if (scriptWake) {
          const lookup = await readScriptWakeJob(context, scriptWake.jobId);
          assertCurrent();
          if (
            "error" in lookup
              ? lookup.retryScriptWake
              : lookup.job?.payload.kind === "script" &&
                resolveCronJobConfigRevision(lookup.job) === scriptWake.jobRevision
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
      if (row.seq <= through) {
        continue;
      }
      const deferred = await admit(row);
      if (deferred) {
        return includeBlockedScriptWake(deferred, rows.slice(index + 1));
      }
      through = row.seq;
    }
    return undefined;
  };
  const dispatchNext = async (scannedRow?: SessionPendingInputRow) => {
    const next = waiting[0];
    if (!next) {
      return undefined;
    }
    const row =
      scannedRow ??
      (
        await retryAsync(
          () => {
            assertCurrent();
            return readSessionQueuedInputPage(target, { id: next.input_id });
          },
          {
            attempts: 2,
            shouldRetry: () => !options.signal.aborted,
            sleep: (ms) => sleepWithAbort(ms, options.signal, { ref: false }),
          },
        )
      ).rows[0];
    if (row?.seq === next.seq && row.input_id === next.input_id && row.run_id === next.run_id) {
      const failure = await admit(row, true);
      if (failure) {
        return failure;
      }
    }
    waiting.shift();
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
        if (wake) {
          await racePromiseWithAbortSignal(wake, options.signal);
          wake = undefined;
        }
        const failure = await run(() => dispatchNext());
        if (failure) {
          // One retry covers both, so keep the scan's: it may have to run without a new message.
          return defer(scanFailure ?? failure);
        }
      }
    } catch (error) {
      if (!options.signal.aborted) {
        context.logGateway.warn("Saved command results are waiting for restart recovery.");
        return defer(scanFailure ?? { error, retryScriptWake: false });
      }
    } finally {
      draining = false;
    }
    return undefined;
  };
  const advance = async () => {
    const retryLater = (error: unknown): QueuedInputReplayFailure => {
      assertCurrent();
      return { error, retryScriptWake: false };
    };
    const failure = scanned ? undefined : await continuePage().catch(retryLater);
    scanFailure = failure;
    scanned = !failure;
    // Only this start may use the scanned row. A later one reads it again: it may be withdrawn.
    const scannedRow = firstResult;
    firstResult = undefined;
    if (!draining && waiting.length && !wake) {
      const blocked = await dispatchNext(scannedRow).catch(retryLater);
      if (blocked) {
        return failure ?? blocked;
      }
    }
    if (!draining && waiting.length) {
      options.onPending?.(drain());
    }
    return failure;
  };
  let flight: Promise<void> | undefined;
  function defer(initial: QueuedInputReplayFailure): DeferredQueuedInputReplay {
    let failure = initial;
    return {
      error: initial.error,
      get retryScriptWake() {
        return failure.retryScriptWake;
      },
      shouldRetry: (error) => failure.retryScriptWake && failure.error === error,
      resume() {
        flight ??= run(async () => {
          const remaining = await advance();
          if (remaining) {
            failure = remaining;
            throw remaining.error;
          }
        }).finally(() => {
          flight = undefined;
        });
        return flight;
      },
    };
  }
  const deferred = await advance();
  return deferred && defer(deferred);
}
