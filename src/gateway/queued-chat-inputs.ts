import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import { captureOwedRequesterTarget } from "../agents/bash-tools.exec-notify.js";
import { wakeForResultOf, wakeForSubagentResult } from "../agents/subagents/result.js";
import { readExecExitDelivery } from "../auto-reply/reply/exec-exit-delivery.js";
import type {
  ScriptWakeOrigin,
  SessionEventReceipt,
} from "../auto-reply/reply/session-event-contract.js";
import { captureSessionEventTargetForHost } from "../auto-reply/reply/session-event-target.js";
import { readMessageClientSources } from "../chat/message-client-source.js";
import { readTranscriptSenderIdentity } from "../chat/sender-identity.js";
import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
import { appendSessionTranscriptReport } from "../config/sessions/session-accessor.js";
import { runWithoutSessionActorStorage } from "../config/sessions/session-actor-storage-binding.js";
import type { SessionPendingInputEndCause } from "../config/sessions/session-pending-input-end-cause.types.js";
import { readSessionQueuedInputPage } from "../config/sessions/session-pending-input-history.js";
import { retireLegacyOwedOutput } from "../config/sessions/session-pending-input-legacy-output.js";
import { readSessionPendingInputReceiptsInWorker } from "../config/sessions/session-pending-input-receipts.js";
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
import { loadCronJobsStoreWithConfigJobs } from "../cron/store.js";
import { hashSavedLoginJob } from "../cron/store/row-codec.js";
import {
  assertAgentRunLifecycleGenerationCurrent,
  getAgentEventLifecycleGeneration,
} from "../infra/agent-events.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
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
import { readSubagentOrigin, type Owed } from "../sessions/owed.js";
import { readReplyRecipient } from "../sessions/reply-recipient.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import { captureSourcePolicy } from "../sessions/source-policy.js";
import { MEDIA_ONLY_USER_TEXT } from "../sessions/user-turn-media.js";
import { resolvePendingInputEndCause } from "../sessions/user-turn-transcript-processing.js";
import { buildRunUserTurnIdempotencyKey } from "../sessions/user-turn-transcript.metadata.js";
import { wakeForOwed, type OwedWake } from "../sessions/wake.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { withAgentInputRecovery } from "../state/agent-database-preparation-context.js";
import { getResidentUserProfileDisplay } from "../state/user-profile-list.js";
import { INTERNAL_MESSAGE_CHANNEL, isBrowserCopilotClient } from "../utils/message-channel.js";
import { UNDELIVERED_SEND_NOTICE_SOURCE } from "./chat-display-projection.sanitize.js";
import { decodeQueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { restoreGatewayQueuedOperatorRecovery } from "./operator-run-recovery.js";
import { isInputPaused, queuedChatInputAdmission } from "./queued-chat-input-admission.js";
import { dispatchGatewayRequestInProcess } from "./server-in-process-dispatch.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { withSessionSendDelivery } from "./session-send-delivery.js";
import { prepareSessionSystemTurnAuthority } from "./session-sharing-authorization-async.js";
import { resolveGatewaySessionStoreTargetInWorker } from "./session-utils-store-worker.js";

type Target = { agentId: string; storePath: string; sessionKey: string; sessionId: string };

function readSendingAgentId(
  message: ReturnType<typeof parseSessionPendingInputMessage>,
  target: Target,
) {
  return (
    readReplyRecipient(message)?.agentId ??
    (message.provenance?.sourceSessionKey === target.sessionKey ? target.agentId : undefined)
  );
}

async function readSendingSession(
  context: GatewayRequestContext,
  send: { sourceSessionKey: string; sourceAgentId?: string; acceptedAt: number },
  assertCurrent?: () => void,
) {
  const sender = await resolveGatewaySessionStoreTargetInWorker({
    cfg: context.getRuntimeConfig(),
    key: send.sourceSessionKey,
    agentId: send.sourceAgentId,
    assertActive: assertCurrent,
    projection: "full",
  });
  const entry = sender.store[sender.canonicalKey];
  // A reset or /new keeps sessionId and createdAt but restarts sessionStartedAt; a missing value is not a new chat.
  return !entry ||
    (entry.sessionStartedAt !== undefined && entry.sessionStartedAt > send.acceptedAt)
    ? undefined
    : { sender, entry };
}

/** Tells the agent that sent a queued `sessions_send` message about a dropped or unconfirmed send. */
export async function noticeUndeliveredSend(
  context: GatewayRequestContext,
  target: Pick<Target, "sessionKey" | "agentId">,
  send: {
    provenance?: InputProvenance;
    sourceAgentId?: string;
    inputId: string;
    runId: string;
    acceptedAt: number;
    turnStopped?: boolean;
    unconfirmed?: boolean;
    ownerRelay?: { agentId: string; sessionKey: string };
  },
  assertCurrent?: () => void,
) {
  const { provenance } = send;
  const sourceSessionKey = send.ownerRelay?.sessionKey ?? provenance?.sourceSessionKey;
  if (
    (provenance?.kind !== "inter_session" &&
      !(provenance?.kind === "external_user" && send.ownerRelay)) ||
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
  const sending = await readSendingSession(
    context,
    {
      sourceSessionKey,
      sourceAgentId: send.ownerRelay?.agentId ?? send.sourceAgentId,
      acceptedAt: send.acceptedAt,
    },
    assertCurrent,
  );
  if (!sending) {
    context.logGateway.warn(
      send.unconfirmed
        ? `Message ${send.runId} from ${sourceSessionKey} may not have been delivered, and its sending chat no longer exists or was reset.`
        : `Queued message ${send.runId} from ${sourceSessionKey} to ${target.sessionKey} was dropped at restart, and its sending chat no longer exists or was reset.`,
    );
    return;
  }
  const { sender, entry } = sending;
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
                content: send.unconfirmed
                  ? `A message from this chat (runId ${send.runId}) may not have been delivered because the Gateway restarted. Check with the recipient before sending it again.`
                  : `OpenClaw did not deliver a message this chat sent to ${recipientKey} (runId ${send.runId}), because ${send.turnStopped ? "the running turn did not read it" : "the Gateway restarted before it ran"}. Send it again if it is still needed.`,
                display: Boolean(send.ownerRelay),
                details: {
                  source: send.ownerRelay
                    ? "owner-undelivered-send"
                    : UNDELIVERED_SEND_NOTICE_SOURCE,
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

function isQueuedInputPaused(
  context: GatewayRequestContext,
  target: Target,
  row: SessionPendingInputRow,
  profileId: string | undefined,
): boolean {
  const entry = runWithoutSessionActorStorage(
    () =>
      getSessionRowProjection(context)?.readCapabilityEntry({
        agentId: target.agentId,
        storePath: target.storePath,
        key: target.sessionKey,
      })?.entry,
  );
  return isInputPaused(entry, row.accepted_at, profileId);
}

export async function deliverUnreadSend(
  context: GatewayRequestContext,
  target: Target,
  runId: string,
): Promise<boolean> {
  let page = await readSessionQueuedInputPage(target);
  const key = buildRunUserTurnIdempotencyKey(runId);
  const find = () => page.rows.find((entry) => entry.idempotency_key === key);
  while (!find() && page.nextBefore !== undefined) {
    page = await readSessionQueuedInputPage(target, { before: page.nextBefore });
  }
  const row = find();
  const receipts = () => readSessionPendingInputReceiptsInWorker(target, { runIds: [runId] });
  if (!row) {
    return (await receipts()).some((input) => input.state === "consumed");
  }
  const assertCurrent = () => {};
  try {
    if (!row.origin_source_json) {
      throw new Error("The sender's sign-in was not saved with the message.");
    }
    const message = parseSessionPendingInputMessage(row.message_json);
    if (readOwnerRelay(row)) {
      return await runInDetachedAsyncContext(async () => {
        const deferred = await continueSessionQueuedInputs(context, target, {
          signal: new AbortController().signal,
          assertCurrent,
          inputId: row.input_id,
          noticeUndelivered: async () => {},
        });
        if (deferred) {
          throw deferred.error;
        }
        return (await receipts()).some((input) => input.state === "consumed" || !input.cancelled);
      });
    }
    await recoverSessionSend(context, target, row, message, undefined, assertCurrent);

    return true;
  } catch (error) {
    context.logGateway.warn(`Unread message ${runId} was not delivered: ${String(error)}`);
    await failQueuedInput(context, target, row, assertCurrent, "failed");
    return false;
  }
}

function readOwnerRelay(row: SessionPendingInputRow) {
  if (!row.origin_source_json) {
    return undefined;
  }
  try {
    const source = decodeQueuedOperatorRecoverySource(JSON.parse(row.origin_source_json));
    return "ownerRelay" in source ? source.ownerRelay : undefined;
  } catch {
    return undefined;
  }
}

async function failQueuedInput(
  context: GatewayRequestContext,
  target: Target,
  row: SessionPendingInputRow,
  assertCurrent: () => void,
  endCause: SessionPendingInputEndCause,
  stop?: { replayGeneration: string; onTransaction: () => void },
  notice = noticeUndeliveredSend,
) {
  // Other causes can follow a started dispatch or a stop, where "not delivered" may be untrue.
  if (endCause === "restart-unrecoverable" || endCause === "revoked") {
    const message = parseSessionPendingInputMessage(row.message_json);
    const relay =
      message.provenance?.kind === "external_user" &&
      message.provenance.sourceTool === "sessions_send"
        ? readOwnerRelay(row)
        : undefined;
    await notice(
      context,
      target,
      {
        provenance: message.provenance,
        ownerRelay: relay,
        sourceAgentId: readSendingAgentId(message, target),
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
  origin: ScriptWakeOrigin,
): Promise<
  | {
      job: Awaited<ReturnType<GatewayRequestContext["cron"]["readJob"]>>;
      current: boolean;
      converted: boolean;
    }
  | QueuedInputReplayFailure
> {
  try {
    const job = await context.cron.readJob(origin.jobId);
    if (!job || resolveCronJobConfigRevision(job) === origin.jobRevision) {
      return { job, current: job !== undefined, converted: false };
    }
    const loaded = await loadCronJobsStoreWithConfigJobs(context.cronStorePath);
    const stored = loaded.configJobs[loaded.store.jobs.findIndex(({ id }) => id === job.id)];
    const converted = hashSavedLoginJob(job.id, stored) === origin.jobRevision;
    return { job, current: converted, converted };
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

async function recoverSessionSend(
  context: GatewayRequestContext,
  target: Target,
  row: SessionPendingInputRow,
  message: ReturnType<typeof parseSessionPendingInputMessage>,
  signal: AbortSignal | undefined,
  assertCurrent: () => void,
) {
  const sourceSessionKey = message.provenance?.sourceSessionKey;
  if (
    !sourceSessionKey ||
    !(await readSendingSession(
      context,
      {
        sourceSessionKey,
        sourceAgentId: readSendingAgentId(message, target),
        acceptedAt: row.accepted_at,
      },
      assertCurrent,
    ))
  ) {
    throw new Error("The sending session was deleted or reset before its queued message ran.");
  }
  const operatorSource = decodeQueuedOperatorRecoverySource(JSON.parse(row.origin_source_json!));
  const authority = await prepareSessionSystemTurnAuthority({
    context,
    ...target,
    preserveRecordedSource: true,
    operatorSource,
    assertCurrent,
  });
  let receipt: SessionEventReceipt | undefined;
  try {
    const expectedTarget = await captureSessionEventTargetForHost(
      target.agentId,
      target.sessionKey,
      {
        operatorAuthority: authority?.authority,
        permissionCeiling: operatorSource.permissionCeiling,
        restored: {
          policy: captureSourcePolicy({}, message["__openclaw"]?.requesterOrigin),
        },
        assertCurrent,
      },
    );
    const { enqueueSessionEventForHost } =
      await import("../auto-reply/reply/session-event-handoff.js");
    receipt = withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, () =>
      enqueueSessionEventForHost(
        extractTextFromChatContent(message.content, {
          joinWith: "\n",
          normalizeText: (value) => value,
        }) || MEDIA_ONLY_USER_TEXT,
        {
          agentId: target.agentId,
          sessionKey: target.sessionKey,
          source: "restart",
          deliver: false,
          expectedTarget,
          recoverQueuedInput: row,
          recoveredInputProvenance: message.provenance && {
            ...message.provenance,
            runId: row.run_id,
          },
          isInputPaused: () =>
            isQueuedInputPaused(context, target, row, authority?.authority.profileId),
          assertCurrent,
          abortSignal: signal,
        },
      ),
    );
    const accepted = await receipt.accepted;
    if (!accepted.ok) {
      throw accepted.cause ?? new Error(accepted.error);
    }
  } finally {
    const release = () => authority?.release();
    if (receipt) {
      void receipt.settled.then(release, release);
    } else {
      release();
    }
  }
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
  const lookup = await readScriptWakeJob(context, origin);
  assertCurrent();
  if ("error" in lookup) {
    return lookup;
  }
  const { job, current, converted } = lookup;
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
    !current ||
    !expectedTarget.retainedScriptWake ||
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
    recoverScriptWake: { row, origin, converted },
    replyExpectation: "allow-silence",
    assertCurrent,
    abortSignal: signal,
  });
  const result = await receipt.accepted;
  if (!result.ok) {
    throw result.cause ?? new Error(result.error);
  }
  return undefined;
}

async function* readQueuedInputsInOrder(target: Target, order: readonly string[]) {
  const inputIds = new Map<string, string>();
  let before: number | undefined;
  do {
    const page = await readSessionQueuedInputPage(target, { before });
    for (const row of page.rows) {
      inputIds.set(row.run_id, row.input_id);
    }
    before = page.nextBefore;
  } while (before !== undefined);
  for (const runId of order) {
    const id = inputIds.get(runId);
    if (id) {
      yield* (await readSessionQueuedInputPage(target, { id })).rows;
    }
  }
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
    ownsInput?: (row: SessionPendingInputRow) => boolean;
    inputId?: string;
    noticeUndelivered?: typeof noticeUndeliveredSend;
  },
): Promise<DeferredQueuedInputReplay | undefined> {
  const assertCurrent = () => {
    options.signal.throwIfAborted();
    options.assertCurrent();
  };
  // Results owed to this chat go to its wake owner after the scan, so they never hold up a person.
  const owedResults: OwedWake[] = [];
  const admitOwed = new Map<string, OwedWake["admit"]>();
  const replayed = new Set<number>();
  const admit = async (row: SessionPendingInputRow) => {
    assertCurrent();
    const message = parseSessionPendingInputMessage(row.message_json);
    const owedKind = readOwedKind(row.message_json);
    const owedText = message.content;
    const originFacts = asOptionalRecord(asOptionalRecord(message)?.originFacts);
    const owedSource = originFacts?.operatorSource;
    const subagent = readSubagentOrigin(originFacts?.subagent);
    if (
      !subagent &&
      isOwedExecOutputForRetirement(message) &&
      typeof owedText === "string" &&
      isMissingOwedExecRequester(owedSource) &&
      row.origin_source_json === null &&
      (options.endCause === undefined || options.endCause === "restart-unrecoverable")
    ) {
      await retireLegacyOwedOutput(target, row, assertCurrent);
      return undefined;
    }
    // A cron run's chat ended with the run, so its results have no later turn to wait for.
    const knownCause =
      options.endCause ??
      (owedKind && isCronRunSessionKey(target.sessionKey) ? "restart-unrecoverable" : undefined);
    if (knownCause) {
      await failQueuedInput(
        context,
        target,
        row,
        assertCurrent,
        knownCause,
        undefined,
        options.noticeUndelivered,
      );
      return undefined;
    }
    let admitted: Awaited<ReturnType<typeof restoreGatewayQueuedOperatorRecovery>> | undefined;
    let dispatchAttempted = false;
    let awaitingAdmission = true;
    let recoveringScriptWake = false;
    try {
      if (subagent && owedKind && typeof owedText === "string") {
        const owed: Owed = {
          id: row.idempotency_key,
          to: chatRef(target),
          kind: owedKind,
          text: owedText,
          originFacts: {
            operatorSource: owedSource ? decodeQueuedOperatorRecoverySource(owedSource) : undefined,
            sourcePolicy: originFacts?.sourcePolicy,
            sourceRunId: normalizeOptionalString(originFacts?.sourceRunId),
            subagent,
          },
        };
        owedResults.push(
          wakeForSubagentResult(owed, subagent, target.sessionId, context.resolveGatewayContext),
        );
        return undefined;
      }
      if (owedKind && typeof owedText === "string") {
        const requester = JSON.stringify(owedSource) ?? "";
        const sourcePolicy = originFacts?.sourcePolicy;
        const access = JSON.stringify([requester, sourcePolicy]);
        const admitRequester =
          admitOwed.get(access) ??
          (() =>
            run(() =>
              captureOwedRequesterTarget(chatRef(target), originFacts, context, assertCurrent),
            ));
        admitOwed.set(access, admitRequester);
        owedResults.push({
          owed: {
            id: row.idempotency_key,
            to: chatRef(target),
            kind: owedKind,
            text: owedText,
            originFacts: {
              sourceRunId: normalizeOptionalString(originFacts?.sourceRunId),
              sharedRuns: originFacts?.sharedRuns === true || undefined,
              execDelivery: readExecExitDelivery(originFacts?.execDelivery),
              mcpTask: originFacts?.mcpTask === true || undefined,
              operatorSource: owedSource,
              sourcePolicy,
            },
          },
          sessionId: target.sessionId,
          requester,
          admit: admitRequester,
        });
        return undefined;
      }
      if (
        message["__openclaw"]?.activeSteer ||
        (!message["__openclaw"]?.chatSendRuntime?.recordingRevision &&
          readPersistedMediaFacts(message)?.some(isRecordedAudioFact))
      ) {
        await failQueuedInput(
          context,
          target,
          row,
          assertCurrent,
          "restart-unrecoverable",
          undefined,
          options.noticeUndelivered,
        );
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
        message.provenance.sourceTool === "sessions_send" &&
        row.origin_source_json
      ) {
        await recoverSessionSend(context, target, row, message, options.signal, assertCurrent);
        return undefined;
      }
      if (sender?.type !== "profile") {
        throw new Error("Queued input sender has no current human principal");
      }
      if (!row.origin_source_json) {
        throw new Error("Queued input has no original operator source; submit a new request.");
      }
      // A person's message never waits for older command results: each of those can take a turn.
      const source = decodeQueuedOperatorRecoverySource(JSON.parse(row.origin_source_json));
      const relay = "ownerRelay" in source ? source.ownerRelay : undefined;
      const sending =
        relay &&
        (await readSendingSession(
          context,
          {
            sourceSessionKey: relay.sessionKey,
            sourceAgentId: relay.agentId,
            acceptedAt: row.accepted_at,
          },
          assertCurrent,
        ));
      if (
        relay &&
        (message.provenance?.kind !== "external_user" ||
          message.provenance.sourceTool !== "sessions_send" ||
          !context.isSessionOrchestrator?.(relay.agentId) ||
          !sending)
      ) {
        throw new Error("The original sending chat is no longer authorized.");
      }
      const savedRequest = "agentRequest" in source ? source.agentRequest : undefined;
      const { toolsAllow, ...request } = savedRequest ?? {};
      const agentRequest = savedRequest && request;
      admitted = await restoreGatewayQueuedOperatorRecovery({
        agentId: target.agentId,
        context,
        source,
        assertCurrent,
      });
      const { authority } = admitted;
      if (authority.profileId !== sender.id) {
        throw new Error("Queued input operator source does not match its sender.");
      }
      if (relay && (!authority.grant.owner || authority.participationCeiling)) {
        throw new Error("The original owner can no longer send this request.");
      }
      const profile = getResidentUserProfileDisplay(authority.profileId);
      const client = createSyntheticPluginRuntimeClient({
        ...(relay && {
          agentToolCaller: {
            ...relay,
            workerMessageOwner: authority.profileId,
            senderPermissionMode: source.permissionCeiling,
          },
        }),
        authenticatedUserProfile: admitted.authenticatedUserProfile,
        operatorRoleActor: { kind: "operator", profileId: authority.profileId },
        operatorRunAuthority: authority,
        pluginSubagentToolsAllow: toolsAllow,
        scopes: [...authority.scopes],
      });
      const agentReplay = agentRequest && {
        ...agentRequest,
        ...(relay && { inputProvenance: message.provenance }),
        agentId: target.agentId,
        sessionKey: target.sessionKey,
        sessionId: target.sessionId,
        expectedExistingSessionId: target.sessionId,
        replyChannel: INTERNAL_MESSAGE_CHANNEL,
        idempotencyKey: row.run_id,
        message: extractTextFromChatContent(message.content, { normalizeText: (text) => text }),
      };
      let execution: Promise<void> | undefined;
      const waitForOwner =
        Boolean(relay) && !isQueuedInputPaused(context, target, row, authority.profileId);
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
              acceptedAt: row.accepted_at,
            },
            recoverQueuedInput: row,
            isInputPaused: () => isQueuedInputPaused(context, target, row, authority.profileId),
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
          () => {
            const dispatch = () =>
              dispatchGatewayRequestInProcess(
                agentReplay ? "agent" : "chat.send",
                agentReplay ?? {
                  agentId: target.agentId,
                  sessionKey: target.sessionKey,
                  sessionId: target.sessionId,
                  idempotencyKey: row.run_id,
                  deliver: message["__openclaw"]?.chatSendDelivery?.deliver,
                  originatingChannel: message["__openclaw"]?.chatSendDelivery?.originatingChannel,
                  originatingTo: message["__openclaw"]?.chatSendDelivery?.originatingTo,
                  originatingAccountId:
                    message["__openclaw"]?.chatSendDelivery?.originatingAccountId,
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
                  ...(relay && {
                    systemInputProvenance: message.provenance,
                    suppressCommandInterpretation: true,
                  }),
                  queueMode: "followup",
                },
                {
                  context,
                  client,
                  signal: options.signal,
                  expectFinal: waitForOwner,
                  onExecution: (pending) => {
                    execution = pending;
                  },
                },
              );
            return relay && sending
              ? withSessionSendDelivery(
                  {
                    delivery: {
                      version: 1,
                      runId: row.run_id,
                      sandboxed: false,
                      message:
                        extractTextFromChatContent(message.content, {
                          normalizeText: (text) => text,
                        }) || MEDIA_ONLY_USER_TEXT,
                      source: {
                        agentId: sending.sender.agentId,
                        sessionKey: sending.sender.canonicalKey,
                        sessionId: sending.entry.sessionId,
                        lifecycleRevision: sending.entry.lifecycleRevision,
                      },
                      target: {
                        agentId: target.agentId,
                        sessionKey: target.sessionKey,
                        sessionId: target.sessionId,
                      },
                    },
                  },
                  dispatch,
                )
              : dispatch();
          },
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
      await failQueuedInput(
        context,
        target,
        row,
        assertCurrent,
        endCause,
        undefined,
        options.noticeUndelivered,
      );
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
          const lookup = await readScriptWakeJob(context, scriptWake);
          assertCurrent();
          if (
            "error" in lookup
              ? lookup.retryScriptWake
              : lookup.job?.payload.kind === "script" && lookup.current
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
      id: options.inputId,
    });
    if (page.nextBefore !== undefined) {
      const deferred = await continuePage(page.nextBefore);
      if (deferred) {
        return includeBlockedScriptWake(deferred, page.rows);
      }
    }
    const order =
      options.inputId === undefined && page.nextBefore === undefined
        ? getSessionRowProjection(context)?.readCapabilityEntry({
            agentId: target.agentId,
            storePath: target.storePath,
            key: target.sessionKey,
          })?.entry?.queueOrder
        : undefined;
    const rows = async function* () {
      if (order) {
        yield* readQueuedInputsInOrder(target, order);
      }
      yield* page.rows.toReversed();
    };
    for await (const row of rows()) {
      if (replayed.has(row.seq)) {
        continue;
      }
      const deferred = await admit(row);
      if (deferred) {
        return includeBlockedScriptWake(
          deferred,
          page.rows.filter(({ seq }) => seq !== row.seq && !replayed.has(seq)),
        );
      }
      replayed.add(row.seq);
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
  const advance = async () => {
    const failure = await continuePage().catch((error: unknown): QueuedInputReplayFailure => {
      assertCurrent();
      return { error, retryScriptWake: false };
    });
    for (const result of owedResults.splice(0)) {
      const helper = result.owed.originFacts?.subagent;
      if (helper) {
        wakeForResultOf(helper.runId, result);
      } else {
        wakeForOwed(result);
      }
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
