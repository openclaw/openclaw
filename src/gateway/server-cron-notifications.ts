// Sends announce and webhook notifications for cron completion/failure events.
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveUserTimezone } from "../agents/date-time.js";
import { resolveAgentTimeoutMs } from "../agents/timeout.js";
import { enqueueSessionEventForHost } from "../auto-reply/reply/session-event-handoff.js";
import type { CliDeps } from "../cli/deps.types.js";
import { resolveControlUiAutomationRunUrl } from "../config/control-ui-link-base.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import { redactCronCommandSummaryForExternalDelivery } from "../cron/command-output-summary.js";
import { commitCronConversationResult } from "../cron/conversation-result.js";
import { resolveCronDeliveryPlan, sendCronAnnouncePayloadStrict } from "../cron/delivery.js";
import { CRON_QUEUED_JOB_REMOVED } from "../cron/execution-error-constants.js";
import { retryTransientDirectCronDelivery } from "../cron/isolated-agent/delivery-dispatch-policy.js";
import {
  requiresExternalCronDelivery,
  resolveDeliveryTarget,
} from "../cron/isolated-agent/delivery-target.js";
import { createCronExecutionId } from "../cron/run-id.js";
import type { CronEvent, CronService } from "../cron/service.js";
import { resolveCronFailureAlertSessionRoute } from "../cron/service/notification-intents.js";
import type { CronFailureRepairRequest, CronServiceDeps } from "../cron/service/state.js";
import { resolveCronDeliverySessionKey } from "../cron/session-target.js";
import type {
  CronFailureNotificationDelivery,
  CronJob,
  CronWebhookDeliveryOutcome,
} from "../cron/types.js";
import { normalizeHttpWebhookUrl } from "../cron/webhook-url.js";
import { isProvenDeliveryNotSentError } from "../infra/delivery-recovery.shared.js";
import { formatErrorMessage } from "../infra/errors.js";
import { formatZonedTimestamp } from "../infra/format-time/format-datetime.js";
import { withTimeout } from "../infra/fs-safe.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { SsrFBlockedError, type SsrFPolicy } from "../infra/net/ssrf.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { redactSensitiveText } from "../logging/redact.js";
import {
  runWithGatewayDetachedWorkContinuation,
  runWithGatewayIndependentRootWorkContinuation,
} from "../process/gateway-work-admission.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { assertSecretOwnerAvailable } from "../secrets/runtime-degraded-state.js";
import { captureCronJobTurnTarget } from "./cron-job-turn-target.js";
import type { GatewayContextResolver } from "./server-methods/shared-types.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

const CRON_WEBHOOK_TIMEOUT_MS = 10_000;

type CronLogger = {
  warn: (obj: unknown, msg?: string) => void;
};

type CronAgentResolver = (requested?: string | null) => {
  agentId: string;
  cfg: OpenClawConfig;
};

type CronFailureAlertParams = Parameters<
  NonNullable<ConstructorParameters<typeof CronService>[0]["sendCronFailureAlert"]>
>[0] & {
  deps: CliDeps;
  logger: CronLogger;
  resolveCronAgent: CronAgentResolver;
  webhookToken?: unknown;
  ssrfPolicy?: SsrFPolicy;
};

type GatewayCronFailureRepairDeps = {
  failureRepairTimeoutMs: NonNullable<CronServiceDeps["failureRepairTimeoutMs"]>;
  runCronFailureRepair: NonNullable<CronServiceDeps["runCronFailureRepair"]>;
};

/** The owner turn that receives a failing job's notice gets the configured agent timeout. */
export function createGatewayCronFailureRepair(
  cfg: OpenClawConfig,
  resolveGatewayContext: GatewayContextResolver | undefined,
): GatewayCronFailureRepairDeps {
  return {
    failureRepairTimeoutMs: resolveAgentTimeoutMs({ cfg }),
    runCronFailureRepair: (request) => runGatewayCronFailureRepair(request, resolveGatewayContext),
  };
}

/**
 * The owner conversation receives the repair request as a host system turn, with the reply
 * delivered to its last route (thread included). The turn acts for the job's requester, as
 * the job's own runs do, so an owner requester can inspect and update the job it repairs.
 * Runtime error payloads (timeouts, provider errors) are not posted; a turn that failed
 * without delivering a reply hands the notice back to the plain alert.
 */
async function runGatewayCronFailureRepair(
  request: CronFailureRepairRequest,
  resolveGatewayContext: GatewayContextResolver | undefined,
): Promise<void> {
  const deadlineAtMs = performance.now() + request.timeoutMs;
  // The cron run may retire its async scope before this independent repair settles.
  await runWithGatewayDetachedWorkContinuation(async () => {
    const context = resolveGatewayContext?.();
    const job = context?.cron.getJob(request.jobId);
    if (!context || !job) {
      throw new Error("Cron failure repair job or Gateway is unavailable.");
    }
    const agentId = request.agentId ?? parseAgentSessionKey(request.sessionKey)?.agentId;
    if (!agentId) {
      throw new Error("Cron failure repair owner conversation names no agent.");
    }
    const target = await captureCronJobTurnTarget({
      job,
      agentId,
      sessionKey: request.sessionKey,
      context,
    });
    const receipt = enqueueSessionEventForHost(request.message, {
      agentId,
      sessionKey: request.sessionKey,
      source: "cron_failure_repair",
      contextKey: `cron-failure-repair:${request.repairId}`,
      expectedTarget: target,
      // Only the agent's authored reply reaches the chat; the next alert owns escalation.
      suppressErrorDelivery: true,
      // The scheduler's repair brief permits silence; public provenance does not grant it.
      replyExpectation: "optional",
    });
    const accepted = await receipt.accepted;
    if (!accepted.ok) {
      if (accepted.cause instanceof Error && isOperatorAuthorityUnavailable(accepted.cause)) {
        throw accepted.cause;
      }
      throw new Error(`Cron failure repair was not accepted: ${accepted.error}`);
    }
    const outcome = await withTimeout(
      receipt.settled,
      Math.max(1, deadlineAtMs - performance.now()),
      "cron failure repair",
    ).catch((error: unknown) => {
      receipt.cancel();
      throw error;
    });
    // A turn that ran handled the notice whatever it concluded; the next run verifies it. A turn
    // that failed before telling anyone (its models are out of quota too) did not.
    if (
      outcome.status === "cancelled" ||
      !outcome.executionStarted ||
      (outcome.status === "failed" && !outcome.delivered)
    ) {
      throw new Error(`Cron failure repair did not run: ${outcome.error ?? outcome.status}`);
    }
  }, "cron:failure-repair");
}

function redactWebhookUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "<invalid-webhook-url>";
  }
}

function redactOptionalWebhookUrl(url: unknown): string | undefined {
  const normalized = normalizeOptionalString(url);
  return normalized ? redactWebhookUrl(normalized) : undefined;
}

function stripCronJobDiagnostics(job: NonNullable<CronEvent["job"]>) {
  const state = { ...job.state };
  delete state.lastDiagnostics;
  delete state.lastDiagnosticSummary;
  return { ...job, state };
}

function redactCommandCronEventForExternalDelivery(evt: CronEvent, job?: CronJob): CronEvent {
  if (job?.payload.kind !== "command") {
    return evt;
  }
  const summary = redactCronCommandSummaryForExternalDelivery(evt.summary);
  const diagnosticsSummary = redactCronCommandSummaryForExternalDelivery(evt.diagnostics?.summary);
  const diagnosticsEntries = evt.diagnostics?.entries.map((entry) => ({
    ...entry,
    message: redactCronCommandSummaryForExternalDelivery(entry.message) ?? entry.message,
  }));
  const diagnosticsEntriesChanged = diagnosticsEntries?.some(
    (entry, index) => entry.message !== evt.diagnostics?.entries[index]?.message,
  );
  const embeddedJobState = evt.job?.state;
  const stripEmbeddedJobDiagnostics = Boolean(
    embeddedJobState &&
    ("lastDiagnostics" in embeddedJobState || "lastDiagnosticSummary" in embeddedJobState),
  );
  if (
    summary === evt.summary &&
    diagnosticsSummary === evt.diagnostics?.summary &&
    !diagnosticsEntriesChanged &&
    !stripEmbeddedJobDiagnostics
  ) {
    return evt;
  }
  const redacted: CronEvent = { ...evt };
  if (summary !== undefined) {
    redacted.summary = summary;
  } else {
    delete redacted.summary;
  }
  if (evt.diagnostics) {
    redacted.diagnostics = { ...evt.diagnostics };
    if (diagnosticsSummary !== undefined) {
      redacted.diagnostics.summary = diagnosticsSummary;
    } else {
      delete redacted.diagnostics.summary;
    }
    if (diagnosticsEntries) {
      redacted.diagnostics.entries = diagnosticsEntries;
    }
  }
  if (stripEmbeddedJobDiagnostics && evt.job) {
    redacted.job = stripCronJobDiagnostics(evt.job);
  }
  return redacted;
}

function resolveCronCompletionWebhook(delivery: CronJob["delivery"]): string | undefined {
  if (
    normalizeOptionalLowercaseString(delivery?.mode) !== "announce" ||
    normalizeOptionalLowercaseString(delivery?.completionDestination?.mode) !== "webhook"
  ) {
    return undefined;
  }
  return normalizeHttpWebhookUrl(delivery?.completionDestination?.to) ?? undefined;
}

function appendCronFailureAlertDetails(
  message: string,
  runAtMs: number | undefined,
  config: OpenClawConfig,
): string {
  let text = message;
  if (typeof runAtMs === "number" && Number.isFinite(runAtMs)) {
    const timestamp = formatZonedTimestamp(new Date(runAtMs), {
      timeZone: resolveUserTimezone(config.agents?.defaults?.userTimezone),
    });
    if (timestamp) {
      text += `\nRun started: ${timestamp}`;
    }
  }
  return text;
}

function buildCronFinishedWebhookPayload(evt: CronEvent) {
  if (evt.status !== "error") {
    return evt;
  }
  const { summary: _summary, diagnostics: _diagnostics, ...payload } = evt;
  if (evt.job) {
    return {
      ...payload,
      job: stripCronJobDiagnostics(evt.job),
    };
  }
  return payload;
}

async function postCronWebhookStrict(params: {
  webhookUrl: string;
  webhookToken?: string;
  payload: unknown;
  ssrfPolicy?: SsrFPolicy;
  signal?: AbortSignal;
  deadlineAtMs?: number;
  onDeliveryState?: (outcome: CronWebhookDeliveryOutcome) => void;
  assertCurrent?: () => void;
}): Promise<void> {
  const remainingMs =
    params.deadlineAtMs === undefined ? CRON_WEBHOOK_TIMEOUT_MS : params.deadlineAtMs - Date.now();
  if (remainingMs <= 0) {
    const error = new Error("cron webhook delivery deadline exceeded");
    error.name = "TimeoutError";
    throw error;
  }
  const requestTimeoutMs = Math.min(CRON_WEBHOOK_TIMEOUT_MS, remainingMs);
  const requestDeadlineAtMs = Date.now() + requestTimeoutMs;
  assertSecretOwnerAvailable("capability", "cron-webhook");
  let receivedResponse = false;
  const result = await fetchWithSsrFGuard({
    url: params.webhookUrl,
    timeoutMs: requestTimeoutMs,
    policy: params.ssrfPolicy,
    beforeRequest: () => {
      params.assertCurrent?.();
      params.onDeliveryState?.({ status: "unknown" });
    },
    onResponse: () => {
      receivedResponse = true;
    },
    ...(params.signal ? { signal: params.signal } : {}),
    init: {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(params.webhookToken ? { Authorization: `Bearer ${params.webhookToken}` } : {}),
      },
      body: JSON.stringify(params.payload),
    },
  }).catch((error: unknown) => {
    // A connect error after a redirect does not disprove the earlier POST.
    if (params.onDeliveryState && !receivedResponse && isProvenDeliveryNotSentError(error)) {
      params.onDeliveryState({ status: "not-delivered", error: formatErrorMessage(error) });
    }
    throw error;
  });
  let accepted = false;
  try {
    if (!result.response.ok) {
      const error = new Error(`Webhook request failed with HTTP ${result.response.status}`);
      params.onDeliveryState?.({ status: "not-delivered", error: error.message });
      throw error;
    }
    accepted = true;
    params.onDeliveryState?.({ status: "delivered" });
  } finally {
    const cleanup = async () => {
      // Keep response cleanup before guard release inside the request deadline; a non-settling
      // stream cancellation must not retain the dispatcher or Gateway root.
      if (!result.response.bodyUsed) {
        const cancellation = result.response.body?.cancel();
        if (cancellation) {
          await withTimeout(
            cancellation,
            Math.max(1, requestDeadlineAtMs - Date.now()),
            "cron webhook response cleanup",
          ).catch(() => undefined);
        }
      }
      await result.release();
    };
    if (accepted) {
      // A 2xx acknowledgement is the terminal delivery fact. Cleanup must not
      // rewrite it after the receiver has accepted the webhook.
      await cleanup().catch(() => undefined);
    } else {
      await cleanup();
    }
  }
}

/** Posts a detached cron webhook without throwing back into scheduler completion flow. */
async function postCronWebhook(params: {
  webhookUrl: string;
  webhookToken?: string;
  payload: unknown;
  ssrfPolicy?: SsrFPolicy;
  jobId: string;
  logger: CronLogger;
}): Promise<void> {
  try {
    await postCronWebhookStrict(params);
  } catch (err) {
    const blocked = err instanceof SsrFBlockedError;
    params.logger.warn(
      {
        jobId: params.jobId,
        source: "completionDestination",
        [blocked ? "reason" : "err"]: formatErrorMessage(err),
        webhookUrl: redactWebhookUrl(params.webhookUrl),
      },
      blocked ? "cron: webhook delivery blocked by SSRF guard" : "cron: webhook delivery failed",
    );
  }
}

/** Delivers the primary webhook while the cron run still owns its terminal outcome. */
export async function sendGatewayCronWebhook(params: {
  event: CronEvent;
  job: CronJob;
  abortSignal?: AbortSignal;
  deadlineAtMs?: number;
  webhookToken?: unknown;
  ssrfPolicy?: SsrFPolicy;
  onDeliveryState?: (outcome: CronWebhookDeliveryOutcome) => void;
  assertCurrent?: () => void;
}): Promise<CronWebhookDeliveryOutcome> {
  let outcome: CronWebhookDeliveryOutcome = { status: "not-delivered" };
  const publish = (next: CronWebhookDeliveryOutcome) => {
    outcome = next;
    params.onDeliveryState?.(next);
  };
  try {
    const deliveryPlan = resolveCronDeliveryPlan(params.job);
    const webhookUrl = normalizeHttpWebhookUrl(deliveryPlan.to);
    if (!webhookUrl) {
      throw new Error("cron webhook delivery.to must be a valid http(s) URL");
    }
    const event = redactCommandCronEventForExternalDelivery(params.event, params.job);
    await retryTransientDirectCronDelivery({
      jobId: params.job.id,
      label: "webhook",
      ...(params.abortSignal ? { signal: params.abortSignal } : {}),
      ...(params.deadlineAtMs !== undefined ? { deadlineAtMs: params.deadlineAtMs } : {}),
      run: () =>
        postCronWebhookStrict({
          webhookUrl,
          webhookToken: normalizeOptionalString(params.webhookToken),
          ssrfPolicy: params.ssrfPolicy,
          payload: buildCronFinishedWebhookPayload(event),
          signal: params.abortSignal,
          deadlineAtMs: params.deadlineAtMs,
          onDeliveryState: publish,
          assertCurrent: params.assertCurrent,
        }),
      shouldRetryError: (error) =>
        outcome.status === "not-delivered" && !(error instanceof SsrFBlockedError),
    });
    return outcome;
  } catch (error) {
    // Keep an HTTP acknowledgement/rejection even if cleanup fails afterward.
    if (outcome.status !== "delivered" && !outcome.error) {
      publish({ ...outcome, error: formatErrorMessage(error) });
    }
    return outcome;
  }
}

/**
 * Transports a scheduler-authorized cron failure alert. Like the owner repair it can replace,
 * it may start after the failed run's async scope closed, so it must not inherit that abort.
 */
export async function sendGatewayCronFailureAlert(params: CronFailureAlertParams): Promise<void> {
  let enteredAdmission = false;
  let markInitialSettlementFinished!: () => void;
  const initialSettlementFinished = new Promise<void>((resolve) => {
    markInitialSettlementFinished = resolve;
  });
  let initialOutcomeStatus: CronFailureNotificationDelivery["status"] | undefined;
  let lateDeliveredPending = false;
  let lateDeliveryRecorded = false;
  const recordLateDelivered = () => {
    if (lateDeliveryRecorded) {
      return;
    }
    lateDeliveryRecorded = true;
    void initialSettlementFinished
      .then(async () => {
        if (initialOutcomeStatus !== "unknown") {
          return;
        }
        await params.onDeliverySettled({ delivered: true, status: "delivered" });
      })
      .catch((error: unknown) => {
        params.logger.warn(
          { jobId: params.job.id, err: formatErrorMessage(error) },
          "cron: failed to record late failure alert delivery confirmation",
        );
      });
  };
  const onLateDelivered = () => {
    lateDeliveredPending = true;
    if (initialOutcomeStatus !== undefined) {
      recordLateDelivered();
    }
  };
  await runWithGatewayDetachedWorkContinuation(async () => {
    enteredAdmission = true;
    const settled = await sendGatewayCronFailureAlertUnderAdmission(params, onLateDelivered);
    initialOutcomeStatus = settled.outcome.status;
    try {
      await params.onDeliverySettled(settled.outcome);
    } finally {
      markInitialSettlementFinished();
    }
    if (lateDeliveredPending && initialOutcomeStatus === "unknown") {
      recordLateDelivered();
    }
    if (settled.kind === "failed") {
      throw settled.error;
    }
  }, "cron:failure-alert").catch(async (error: unknown) => {
    // Refused admission proves no send ran; admitted transports own their outcomes.
    if (!enteredAdmission) {
      initialOutcomeStatus = "not-delivered";
      try {
        await params.onDeliverySettled({
          delivered: false,
          status: "not-delivered",
          error: formatErrorMessage(error),
        });
      } finally {
        markInitialSettlementFinished();
      }
    }
    throw error;
  });
}

type FailureAlertTransportResult =
  | { kind: "settled"; outcome: CronFailureNotificationDelivery }
  | { kind: "failed"; error: unknown; outcome: CronFailureNotificationDelivery };

async function sendGatewayCronFailureAlertUnderAdmission(
  params: CronFailureAlertParams,
  onLateDelivered: () => void,
): Promise<FailureAlertTransportResult> {
  const state: {
    deliveryState: CronFailureNotificationDelivery["status"];
    timedOut: boolean;
  } = {
    deliveryState: "not-delivered",
    timedOut: false,
  };
  const updateDeliveryState = (next: CronFailureNotificationDelivery["status"]) => {
    if (state.deliveryState === "delivered" && next !== "delivered") {
      return;
    }
    state.deliveryState = next;
    if (state.timedOut && next === "delivered") {
      onLateDelivered();
    }
  };
  const onDeliveryAttempt = (reachedRecipient: boolean) => {
    if (reachedRecipient && state.deliveryState === "not-delivered") {
      updateDeliveryState("unknown");
    }
  };
  try {
    const requestedAgentId = resolveCronJobEffectiveAgentId(
      params.job,
      params.routing.defaultAgentId,
    );
    const { agentId, cfg: runtimeConfig } = params.resolveCronAgent(requestedAgentId);
    if (params.mode === "webhook") {
      if (!params.to) {
        throw new Error("cron failure alert webhook requires a URL");
      }
      const webhookUrl = normalizeHttpWebhookUrl(params.to);
      if (!webhookUrl) {
        throw new Error("cron failure alert webhook requires a valid http(s) URL");
      }
      await postCronWebhookStrict({
        webhookUrl,
        webhookToken: normalizeOptionalString(params.webhookToken),
        ssrfPolicy: params.ssrfPolicy,
        onDeliveryState: (outcome) => {
          updateDeliveryState(outcome.status);
        },
        payload: {
          jobId: params.job.id,
          jobName: params.job.name,
          message: params.payload.text ?? "",
          runAtMs: params.runAtMs,
        },
      });
      return { kind: "settled", outcome: { delivered: true, status: "delivered" } };
    }

    const abortController = new AbortController();
    const deliveryTimeoutError = new Error("cron: failure alert announcement timed out");
    const payload = {
      ...params.payload,
      text: appendCronFailureAlertDetails(params.payload.text ?? "", params.runAtMs, runtimeConfig),
    };
    const announcePromise = (async () => {
      const route = {
        mode: "announce" as const,
        source: "delivery" as const,
        requested: true,
        channel: params.channel,
        target: params.target,
        directPolicy: params.directPolicy,
        to: params.to,
        accountId: params.accountId,
        threadId: params.threadId,
      };
      const session = resolveCronFailureAlertSessionRoute(params.job, agentId, route);
      const conversationKey =
        session.conversationKey ??
        (params.job.sessionTarget === "current" ? session.sessionKey : undefined);
      const resolved = await resolveDeliveryTarget(
        runtimeConfig,
        agentId,
        {
          ...route,
          sessionKey: session.sessionKey,
          sessionTarget: params.job.sessionTarget,
          sourceConversation: session.sourceConversation,
        },
        {
          inheritSessionThread: params.inheritSessionThread,
          boundConversationKey: session.conversationKey,
        },
      );
      if (!resolved.ok) {
        if (
          !conversationKey ||
          (parseAgentSessionKey(conversationKey)?.agentId ?? agentId) !== agentId ||
          resolved.sourceConversationUnavailable ||
          requiresExternalCronDelivery(route, resolved)
        ) {
          throw resolved.error;
        }
        const committed = await commitCronConversationResult({
          config: runtimeConfig,
          agentId,
          jobId: params.job.id,
          runStartedAt: params.runAtMs ?? params.job.state.lastRunAtMs ?? Date.now(),
          idempotencyKey: `cron-failure-alert:${params.job.id}:${params.job.state.lastFailureNotificationId ?? params.runAtMs}`,
          conversation: { sessionKey: conversationKey },
          payloads: [payload],
          signal: abortController.signal,
          deliveryAttemptFence: null,
        });
        if (!committed.ok) {
          throw new Error(committed.reason);
        }
        return { status: "sent" as const };
      }
      return await sendCronAnnouncePayloadStrict({
        deps: params.deps,
        cfg: runtimeConfig,
        agentId,
        jobId: params.job.id,
        target: resolved,
        transcriptRoute: resolved.sessionRoute,
        payload,
        inspectionUrl: resolveControlUiAutomationRunUrl(runtimeConfig, {
          jobId: params.job.id,
          runId:
            params.runAtMs === undefined
              ? undefined
              : createCronExecutionId(params.job.id, params.runAtMs),
        }),
        abortSignal: abortController.signal,
        onDeliveryAttempt,
        onDeliveryState: updateDeliveryState,
      });
    })();
    void announcePromise.then(
      (announceResult) => {
        if (state.timedOut && announceResult.status === "sent") {
          updateDeliveryState("delivered");
        }
      },
      () => undefined,
    );
    // Release Gateway admission on deadline even when a transport ignores abort.
    const result = await withTimeout(announcePromise, CRON_WEBHOOK_TIMEOUT_MS, {
      createError: () => {
        state.timedOut = true;
        abortController.abort(deliveryTimeoutError);
        return deliveryTimeoutError;
      },
    });
    if (result.status === "sent") {
      return { kind: "settled", outcome: { delivered: true, status: "delivered" } };
    }
    const uncertain = result.reason === "adapter_returned_no_identity";
    return {
      kind: "settled",
      outcome: {
        delivered: uncertain ? undefined : false,
        status: uncertain ? "unknown" : "not-delivered",
        error: `cron failure alert ${uncertain ? "outcome is unknown" : "was suppressed"}: ${result.reason}`,
      },
    };
  } catch (err) {
    const error = formatErrorMessage(err);
    if (state.deliveryState === "delivered") {
      params.logger.warn(
        { jobId: params.job.id, err: error },
        state.timedOut
          ? "cron: failure alert delivered before post-send timeout"
          : "cron: failure alert delivered before post-send failure",
      );
      return { kind: "settled", outcome: { delivered: true, status: "delivered" } };
    }
    return {
      kind: "failed",
      error: err,
      outcome: {
        delivered: state.deliveryState === "unknown" ? undefined : false,
        status: state.deliveryState === "unknown" ? "unknown" : "not-delivered",
        error,
      },
    };
  }
}

/** Records unstarted outcomes and fans out completion webhooks. */
export function dispatchGatewayCronFinishedNotifications(params: {
  evt: CronEvent;
  job?: CronJob;
  runNotStarted?: boolean;
  admissionDeferredReason?: "busy" | "active-hours";
  quietTrigger?: boolean;
  resolveCronAgent?: CronAgentResolver;
  logger: CronLogger;
  webhookToken?: unknown;
  ssrfPolicy?: SsrFPolicy;
}): void {
  if (
    params.job &&
    params.resolveCronAgent &&
    !params.quietTrigger &&
    // Active-hours and idle-only deferrals are scheduled behavior, not a failure to resolve.
    // In a job's own session the notice would also feed the next run's context.
    !params.admissionDeferredReason &&
    ((params.evt.status === "skipped" &&
      !(params.runNotStarted && params.evt.error === CRON_QUEUED_JOB_REMOVED)) ||
      (params.evt.status === "error" && params.runNotStarted))
  ) {
    const job = params.job;
    const resolveCronAgent = params.resolveCronAgent;
    void runWithGatewayIndependentRootWorkContinuation(async () => {
      const { agentId, cfg } = resolveCronAgent(job.owner?.agentId ?? job.agentId);
      const sessionKey = job.owner?.sessionKey ?? resolveCronDeliverySessionKey(job);
      if (
        !sessionKey ||
        params.evt.runAtMs === undefined ||
        (params.evt.status === "skipped" && params.evt.triggerFired === false)
      ) {
        return;
      }
      const { entry } = await loadGatewaySessionEntryReadOnlyInWorker({
        cfg,
        agentId,
        key: sessionKey,
      });
      if (!entry) {
        throw new Error("Automation owner conversation is unavailable");
      }
      const reason = params.evt.error ?? params.evt.summary ?? "The run was skipped.";
      const result = await commitCronConversationResult({
        config: cfg,
        agentId,
        jobId: job.id,
        runStartedAt: params.evt.runAtMs,
        conversation: { sessionKey },
        payloads: [
          {
            text: redactSensitiveText(
              `Automation "${job.name}" did not start: ${reason} Check automation history, resolve the cause, then run it again.`,
            ),
          },
        ],
        deliveryAttemptFence: null,
      });
      if (!result.ok) {
        throw new Error(result.reason);
      }
    }, "cron:run-outcome-notice").catch((error: unknown) => {
      params.logger.warn(
        { jobId: job.id, err: formatErrorMessage(error) },
        "cron: run outcome notice failed",
      );
    });
  }
  const webhookToken = normalizeOptionalString(params.webhookToken);
  const redactedWebhookEvent = redactCommandCronEventForExternalDelivery(params.evt, params.job);
  const completionSummary =
    params.job?.payload.kind === "script"
      ? normalizeOptionalString(redactedWebhookEvent.summary)
      : params.evt.summary;
  const completionWebhookUrl = resolveCronCompletionWebhook(params.job?.delivery);

  if (
    params.job?.delivery?.completionDestination?.mode === "webhook" &&
    !normalizeHttpWebhookUrl(params.job.delivery.completionDestination.to)
  ) {
    params.logger.warn(
      {
        jobId: params.evt.jobId,
        deliveryTo: redactOptionalWebhookUrl(params.job.delivery.completionDestination.to),
      },
      "cron: skipped completion webhook delivery, delivery.completionDestination.to must be a valid http(s) URL",
    );
  }

  // Script notify is carried as the prepared completion summary.
  if (completionWebhookUrl && (completionSummary || params.evt.completionStatus === "failed")) {
    const payload = buildCronFinishedWebhookPayload(redactedWebhookEvent);
    // Detached sends own roots so suspension cannot snapshot mid-delivery.
    void runWithGatewayIndependentRootWorkContinuation(
      () =>
        postCronWebhook({
          webhookUrl: completionWebhookUrl,
          webhookToken,
          ssrfPolicy: params.ssrfPolicy,
          payload,
          jobId: params.evt.jobId,
          logger: params.logger,
        }),
      "cron:notification-delivery",
    ).catch((err: unknown) => {
      params.logger.warn(
        { jobId: params.evt.jobId, err: formatErrorMessage(err) },
        "cron: detached notification delivery failed",
      );
    });
  }
}
