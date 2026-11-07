import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveUserTimezone } from "../agents/date-time.js";
import { resolveAgentTimeoutMs } from "../agents/timeout.js";
import { enqueueSessionEventForHost } from "../auto-reply/reply/session-event-handoff.js";
import type { CliDeps } from "../cli/deps.types.js";
import { resolveControlUiAutomationRunUrl } from "../config/control-ui-link-base.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import { redactCronCommandSummaryForExternalDelivery } from "../cron/command-output-summary.js";
import { resolveCronJobConfigRevision } from "../cron/config-revision.js";
import { commitCronConversationResult } from "../cron/conversation-result.js";
import { resolveCronDeliveryPlan, sendCronAnnouncePayloadStrict } from "../cron/delivery.js";
import {
  CRON_QUEUED_JOB_REMOVED,
  CRON_QUEUED_JOB_RESCHEDULED,
} from "../cron/execution-error-constants.js";
import { cronFailureDetailLines, cronRefusalDetail } from "../cron/failure-notification-text.js";
import { shouldIncludeCronInspectLink } from "../cron/inspect-links.js";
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
  CronFailureNotificationDetail,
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
import {
  isProviderErrorDetailsEnabled,
  renderProviderErrorWithoutDetails,
  stripProviderErrorDetails,
} from "../shared/provider-run-failure-presentation.js";
import { captureCronJobTurnTarget } from "./cron-job-turn-target.js";
import { isChannelOwner } from "./operator-admission.js";
import { readOperatorRefusalCause } from "./operator-refusal.js";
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

export function createGatewayCronFailureRepair(
  cfg: OpenClawConfig,
  resolveGatewayContext: GatewayContextResolver | undefined,
): GatewayCronFailureRepairDeps {
  return {
    failureRepairTimeoutMs: resolveAgentTimeoutMs({ cfg }),
    runCronFailureRepair: (request) => runGatewayCronFailureRepair(request, resolveGatewayContext),
  };
}

async function runGatewayCronFailureRepair(
  request: CronFailureRepairRequest,
  resolveGatewayContext: GatewayContextResolver | undefined,
): Promise<void> {
  const deadlineAtMs = performance.now() + request.timeoutMs;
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
      purpose: "repair",
    });
    const receipt = enqueueSessionEventForHost(request.message, {
      agentId,
      sessionKey: request.sessionKey,
      source: "cron_failure_repair",
      contextKey: `cron-failure-repair:${request.repairId}`,
      expectedTarget: target,
      suppressErrorDelivery: true,
      replyExpectation: "optional",
    });
    const accepted = await receipt.accepted;
    if (!accepted.ok) {
      if (accepted.cause instanceof Error && isOperatorAuthorityUnavailable(accepted.cause)) {
        throw accepted.cause;
      }
      throw new Error(`Cron failure repair was not accepted: ${accepted.error}`);
    }
    request.onAccepted?.();
    const revision = resolveCronJobConfigRevision(job);
    const outcome = await withTimeout(
      receipt.settled,
      Math.max(1, deadlineAtMs - performance.now()),
      "cron failure repair",
    ).catch((error: unknown) => {
      receipt.cancel();
      throw error;
    });
    if (
      outcome.status === "cancelled" ||
      !outcome.executionStarted ||
      (outcome.status === "failed" && !outcome.delivered)
    ) {
      throw new Error(`Cron failure repair did not run: ${outcome.error ?? outcome.status}`);
    }
    const current = context.cron.getJob(request.jobId);
    if (outcome.delivered && current && resolveCronJobConfigRevision(current) === revision) {
      request.onOwnerTold?.();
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

function cronErrorWithoutProviderDetails(text: string, agentTurn: boolean): string {
  const stripped = stripProviderErrorDetails(text);
  return !agentTurn || stripped !== text || text.startsWith("cron: ")
    ? stripped
    : renderProviderErrorWithoutDetails(text);
}

const CRON_ALERT_GUIDANCE_LINE =
  /^(?:Next run: |OpenClaw will check again |Your model provider needs a new login\. |Couldn't sign in to the AI service\.)/u;

function cronAlertWithoutProviderDetails(text: string, agentTurn: boolean): string {
  const stripped = stripProviderErrorDetails(text);
  if (!agentTurn || stripped !== text) {
    return stripped;
  }
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith("Last error: "));
  if (start < 0) {
    return text;
  }
  let end = start + 1;
  while (end < lines.length && !CRON_ALERT_GUIDANCE_LINE.test(lines[end] ?? "")) {
    end += 1;
  }
  const value = lines.slice(start, end).join("\n").slice("Last error: ".length);
  return [
    ...lines.slice(0, start),
    `Last error: ${cronErrorWithoutProviderDetails(value, true)}`,
    ...lines.slice(end),
  ].join("\n");
}

function buildCronFinishedWebhookPayload(event: CronEvent, job = event.job) {
  let evt = event;
  if (!isProviderErrorDetailsEnabled(getRuntimeConfigSnapshot() ?? undefined, "cronWebhooks")) {
    const externalError = (text: string) =>
      cronErrorWithoutProviderDetails(text, job?.payload.kind === "agentTurn");
    evt = {
      ...evt,
      ...(evt.error ? { error: externalError(evt.error) } : {}),
      ...(evt.deliveryError ? { deliveryError: stripProviderErrorDetails(evt.deliveryError) } : {}),
      ...(evt.job
        ? {
            job: {
              ...evt.job,
              state: {
                ...evt.job.state,
                ...(evt.job.state.lastError
                  ? { lastError: externalError(evt.job.state.lastError) }
                  : {}),
                ...(evt.job.state.lastDeliveryError
                  ? {
                      lastDeliveryError: stripProviderErrorDetails(evt.job.state.lastDeliveryError),
                    }
                  : {}),
              },
            },
          }
        : {}),
    };
  }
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
    if (params.onDeliveryState && !receivedResponse && isProvenDeliveryNotSentError(error)) {
      params.onDeliveryState({ status: "not-delivered", error: formatErrorMessage(error) });
    }
    throw error;
  });
  let accepted = false;
  try {
    if (!result.response.ok) {
      const error = new Error(`Webhook request failed with HTTP ${result.response.status}`);
      params.onDeliveryState?.({
        status: "not-delivered",
        error: error.message,
        rejected: true,
      });
      throw error;
    }
    accepted = true;
    params.onDeliveryState?.({ status: "delivered" });
  } finally {
    const cleanup = async () => {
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
      await cleanup().catch(() => undefined);
    } else {
      await cleanup();
    }
  }
}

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
          payload: buildCronFinishedWebhookPayload(event, params.job),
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
    if (outcome.status !== "delivered" && !outcome.error) {
      publish({ ...outcome, error: formatErrorMessage(error) });
    }
    return outcome;
  }
}

export async function sendGatewayCronFailureAlert(params: CronFailureAlertParams): Promise<void> {
  let enteredAdmission = false;
  await runWithGatewayDetachedWorkContinuation(async () => {
    enteredAdmission = true;
    const settled = await sendGatewayCronFailureAlertUnderAdmission(params);
    await params.onDeliverySettled(settled.outcome);
    if (settled.kind === "failed") {
      throw settled.error;
    }
  }, "cron:failure-alert").catch(async (error: unknown) => {
    if (!enteredAdmission) {
      await params.onDeliverySettled({
        delivered: false,
        status: "not-delivered",
        error: formatErrorMessage(error),
      });
    }
    throw error;
  });
}

type FailureAlertTransportResult =
  | { kind: "settled"; outcome: CronFailureNotificationDelivery }
  | { kind: "failed"; error: unknown; outcome: CronFailureNotificationDelivery };

async function sendGatewayCronFailureAlertUnderAdmission(
  params: CronFailureAlertParams,
): Promise<FailureAlertTransportResult> {
  const delivery: CronWebhookDeliveryOutcome = { status: "not-delivered" };
  const onDeliveryState = (status: CronWebhookDeliveryOutcome["status"]) => {
    delivery.status = status;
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
        onDeliveryState: (outcome) => onDeliveryState(outcome.status),
        payload: {
          jobId: params.job.id,
          jobName: params.job.name,
          message: isProviderErrorDetailsEnabled(runtimeConfig, "cronWebhooks")
            ? (params.payload.text ?? "")
            : cronAlertWithoutProviderDetails(
                params.payload.text ?? "",
                params.job.payloadKind === "agentTurn",
              ),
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
    const result = await withTimeout(
      (async () => {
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
        if (
          params.listedOwnerOnly &&
          !(
            resolved.ok &&
            isChannelOwner(runtimeConfig, {
              channelId: resolved.channel,
              accountId: resolved.accountId,
              senderId: resolved.to,
            })
          )
        ) {
          throw new Error("No listed Gateway owner can be reached");
        }
        if (!resolved.ok) {
          if (
            !conversationKey ||
            (parseAgentSessionKey(conversationKey)?.agentId ?? agentId) !== agentId ||
            resolved.sourceConversationUnavailable ||
            requiresExternalCronDelivery(route, resolved)
          ) {
            throw resolved.error;
          }
          // A last-route alert can resolve to either a channel or a private
          // conversation. Reserve only after we know which write will happen.
          if (params.beforeOwnerPost && !(await params.beforeOwnerPost())) {
            return { status: "not-requested" as const };
          }
          const committed = await commitCronConversationResult({
            config: runtimeConfig,
            agentId,
            jobId: params.job.id,
            runStartedAt: params.runAtMs ?? params.job.state.lastRunAtMs ?? Date.now(),
            idempotencyKey: `cron-failure-alert:${params.job.id}:${params.job.state.lastFailureNotificationId ?? params.runAtMs}`,
            conversation: { sessionKey: conversationKey },
            displayOnly: params.displayOnly,
            onCommitAttempt: () => onDeliveryState("unknown"),
            payloads: [payload],
            signal: abortController.signal,
            deliveryAttemptFence: null,
          });
          if (!committed.ok) {
            onDeliveryState("not-delivered");
            throw new Error(committed.reason);
          }
          onDeliveryState("delivered");
          return { status: "sent" as const };
        }
        return await sendCronAnnouncePayloadStrict({
          deps: params.deps,
          cfg: runtimeConfig,
          agentId,
          jobId: params.job.id,
          jobName: params.job.name,
          target: resolved,
          transcriptRoute: resolved.sessionRoute,
          displayOnly: params.displayOnly,
          onTranscriptDiagnostic: (message) => {
            params.logger.warn({ jobId: params.job.id }, message);
          },
          payload,
          inspectionUrl: shouldIncludeCronInspectLink(runtimeConfig, "error")
            ? resolveControlUiAutomationRunUrl(runtimeConfig, {
                jobId: params.job.id,
                runId:
                  params.runAtMs === undefined
                    ? undefined
                    : createCronExecutionId(params.job.id, params.runAtMs),
              })
            : undefined,
          inspectionLinkKind: "error",
          abortSignal: abortController.signal,
          onDeliveryState,
        });
      })(),
      CRON_WEBHOOK_TIMEOUT_MS,
      {
        createError: () => {
          abortController.abort(deliveryTimeoutError);
          return deliveryTimeoutError;
        },
      },
    );
    if (result.status === "not-requested") {
      return { kind: "settled", outcome: { status: "not-requested" } };
    }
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
    if (delivery.status === "delivered") {
      return { kind: "settled", outcome: { delivered: true, status: "delivered" } };
    }
    return {
      kind: "failed",
      error: err,
      outcome: {
        delivered: delivery.status === "unknown" ? undefined : false,
        status: delivery.status,
        error,
      },
    };
  }
}

export function dispatchGatewayCronFinishedNotifications(params: {
  evt: CronEvent;
  job?: CronJob;
  runNotStarted?: boolean;
  onRenewalNoticeMissed?: () => Promise<void>;
  failureNotificationDetail?: CronFailureNotificationDetail;
  admissionDeferredReason?: "busy" | "active-hours";
  quietTrigger?: boolean;
  resolveCronAgent?: CronAgentResolver;
  logger: CronLogger;
  webhookToken?: unknown;
  ssrfPolicy?: SsrFPolicy;
}): void {
  const renewal =
    params.failureNotificationDetail?.kind === "missing-creator-channel"
      ? params.failureNotificationDetail
      : undefined;
  if (
    params.job &&
    params.resolveCronAgent &&
    (!renewal || params.onRenewalNoticeMissed) &&
    !params.quietTrigger &&
    !params.admissionDeferredReason &&
    ((params.evt.status === "skipped" &&
      !(
        params.runNotStarted &&
        (params.evt.error === CRON_QUEUED_JOB_REMOVED ||
          params.evt.error === CRON_QUEUED_JOB_RESCHEDULED)
      )) ||
      (params.evt.status === "error" &&
        params.runNotStarted &&
        !(
          ((params.job.state.consecutiveErrors ?? 0) > 1 &&
            readOperatorRefusalCause(params.evt.error)) ||
          (!renewal &&
            (params.job.state.lastFailureAlertAtMs ?? 0) >= (params.evt.runAtMs ?? Infinity))
        )))
  ) {
    const job = params.job;
    const resolveCronAgent = params.resolveCronAgent;
    let mayHavePosted = false;
    const post = async () => {
      const { agentId, cfg } = resolveCronAgent(job.owner?.agentId ?? job.agentId);
      const sessionKey = job.owner?.sessionKey ?? resolveCronDeliverySessionKey(job);
      if (
        (!renewal &&
          (job.failureAlert === false ||
            (!job.failureAlert && cfg.cron?.failureAlert?.enabled === false))) ||
        !sessionKey ||
        params.evt.runAtMs === undefined ||
        (params.evt.status === "skipped" && params.evt.triggerFired === false)
      ) {
        return params.onRenewalNoticeMissed?.();
      }
      const { entry } = await loadGatewaySessionEntryReadOnlyInWorker({
        cfg,
        agentId,
        key: sessionKey,
      });
      if (!entry) {
        throw new Error("Automation owner conversation is unavailable");
      }
      const refusal = readOperatorRefusalCause(params.evt.error);
      const reason = refusal
        ? cronRefusalDetail(refusal)
        : `${params.evt.error ?? params.evt.summary ?? "The run was skipped."} Check automation history, resolve the cause, then run it again.`;
      const text = renewal
        ? [
            `Automation "${job.name}" did not start.`,
            ...cronFailureDetailLines(undefined, renewal, {
              endedOneTime: job.schedule.kind === "at" && job.state.oneShotEnded,
            }),
          ].join("\n")
        : `Automation "${job.name}" did not start: ${reason}`;
      const result = await commitCronConversationResult({
        config: cfg,
        agentId,
        jobId: job.id,
        runStartedAt: params.evt.runAtMs,
        conversation: { sessionKey },
        payloads: [{ text: redactSensitiveText(text) }],
        ...(renewal ? { displayOnly: true } : {}),
        onCommitAttempt: () => {
          mayHavePosted = true;
        },
        deliveryAttemptFence: null,
      });
      if (!result.ok) {
        mayHavePosted = false;
        throw new Error(result.reason);
      }
    };
    const failed = async (error: unknown) => {
      params.logger.warn(
        { jobId: job.id, err: formatErrorMessage(error) },
        "cron: run outcome notice failed",
      );
      // An exception after the write began can mean only the acknowledgement was lost.
      if (!mayHavePosted) {
        await params.onRenewalNoticeMissed?.();
      }
    };
    // Settle the reminder before releasing Gateway work. Admission itself can also fail.
    void runWithGatewayIndependentRootWorkContinuation(
      () => post().catch(failed),
      "cron:run-outcome-notice",
    ).catch(failed);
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

  if (completionWebhookUrl && (completionSummary || params.evt.completionStatus === "failed")) {
    const payload = buildCronFinishedWebhookPayload(redactedWebhookEvent, params.job);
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
