/** Resolves and emits cron failure-alert notifications. */
import { randomUUID } from "node:crypto";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  normalizeOptionalStringifiedId,
  normalizeOptionalThreadValue,
} from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { classifyOAuthRefreshFailure } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { resolveUserTimezone } from "../../agents/date-time.js";
import type { FailoverReason } from "../../agents/failover/signal.js";
import { AUTH_INVALID_TOKEN_USER_TEXT } from "../../agents/failover/user-copy.js";
import { buildProviderLoginRecovery } from "../../auto-reply/provider-login-recovery.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { findChatChannelLabel } from "../../channels/ids.js";
import { normalizeAnyChannelId } from "../../channels/registry-normalize.js";
import type { CronConfig } from "../../config/types.cron.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { formatZonedTimestamp } from "../../infra/format-time/format-datetime.js";
import { resolveTargetPrefixedChannel } from "../../infra/outbound/channel-target-prefix.js";
import { normalizeTargetForProvider } from "../../infra/outbound/target-normalization.js";
import { resolveSessionDeliveryTarget } from "../../infra/outbound/targets-session.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import {
  resolveCronDeliveryDefaultsScope,
  resolveCronFailureAlertDefaults,
} from "../delivery-defaults.js";
import { resolveCronDeliveryPlan, resolveFailureDestination } from "../delivery-plan.js";
import { cronFailureDetailLines } from "../failure-notification-text.js";
import { resolveCronDeliverySessionKey } from "../session-target.js";
import { hasCanonicalCronDeliveryMode } from "../store/delivery-codec.js";
import type {
  CronCompletionStatus,
  CronDeliveryTrace,
  CronFailureNotificationDelivery,
  CronFailureNotificationDetail,
  CronJob,
  CronJobPatch,
  CronMessageChannel,
  CronRunErrorClassification,
  CronStoredJob,
} from "../types.js";
import { applyFailureThreadMove, canKeepRecipientThread } from "./delivery-merge.js";
import { buildCronFailureRepairBrief } from "./failure-repair-brief.js";
import { isJobEnabled } from "./jobs-scheduling.js";
import {
  cronNotificationJob,
  type CronNotificationIntent,
  type ResolvedFailureAlert,
} from "./notification-intents.js";
import type { CronJobPolicyContext, DeferredCronNotifications } from "./state.js";

const DEFAULT_FAILURE_ALERT_AFTER = 1;
const DEFAULT_FAILURE_ALERT_COOLDOWN_MS = 60 * 60_000; // 1 hour
// The same unresolved failure is raised again at most daily, so a fix that did not
// work is noticed on the next run of a daily or weekly job without hourly noise.
const SAME_FAILURE_REMINDER_MS = 24 * 60 * 60_000;
// Incident signature of an owner-conversation repair request; failure signatures are hashes.
const REPAIR_SIGNATURE = "owner-repair";

/** Returns the last failure-notification delivery trace persisted on a cron job. */
export function failureNotificationDeliveryFromJobState(
  job: CronJob,
): CronFailureNotificationDelivery | undefined {
  const status = job.state.lastFailureNotificationDeliveryStatus;
  if (!status || status === "not-requested") {
    return undefined;
  }
  return {
    delivered: job.state.lastFailureNotificationDelivered,
    status,
    error: job.state.lastFailureNotificationDeliveryError,
  };
}

export function hasStoredFailureThread(job: CronStoredJob) {
  return (
    Boolean(job.failureAlert && job.failureAlert.threadId != null) ||
    job.delivery?.failureDestination?.threadId != null
  );
}

export function failureThreadSessionKey(job: CronStoredJob, patch: CronJobPatch) {
  return patch.delivery &&
    ("to" in patch.delivery || "channel" in patch.delivery) &&
    hasStoredFailureThread(job)
    ? resolveCronDeliverySessionKey({
        sessionKey: job.sessionKey,
        sessionTarget: job.sessionTarget,
      })
    : undefined;
}

export function retargetFailureThreads(
  previous: CronStoredJob,
  job: CronStoredJob,
  patch: CronJobPatch,
  deps: {
    cronConfig?: CronConfig;
    defaultAgentId?: string;
    rememberedDelivery?: DeliveryContext;
    configuredChannels?: readonly string[];
  },
) {
  if (
    !hasStoredFailureThread(previous) ||
    !(patch.delivery || "agentId" in patch || "sessionKey" in patch)
  ) {
    return undefined;
  }
  const recipient = (source: CronStoredJob, nested: boolean) => {
    const route = resolveFailureAlert(
      { deps },
      {
        ...source,
        delivery:
          source.delivery?.mode === "none"
            ? { ...source.delivery, mode: "announce" }
            : source.delivery,
        failureAlert: nested ? {} : source.failureAlert,
      },
    );
    if (route?.mode !== "announce" || route.target === "owner") {
      return undefined;
    }
    return resolveSessionDeliveryTarget({
      requestedChannel: route.channel,
      explicitTo: route.to,
      fallbackChannel:
        deps.configuredChannels?.length === 1 ? deps.configuredChannels[0] : undefined,
      turnSourceChannel: deps.rememberedDelivery?.channel,
      turnSourceTo: deps.rememberedDelivery?.to,
      allowMismatchedLastTo: route.channel === "last",
    });
  };
  const moved = (nested: boolean) => {
    const before = recipient(previous, nested);
    const after = recipient(job, nested);
    return Boolean(
      before &&
      after?.to &&
      (before.channel !== after.channel ||
        !before.to ||
        !canKeepRecipientThread(before.to, after.to, after.channel, "failure")),
    );
  };
  const alert = job.failureAlert;
  const destination = job.delivery?.failureDestination;
  const moveDestination =
    destination &&
    !destination.to &&
    destination.threadId != null &&
    !(patch.delivery?.failureDestination && "threadId" in patch.delivery.failureDestination) &&
    moved(true);
  const moveAlert =
    alert &&
    !alert.to &&
    alert.threadId != null &&
    !(patch.failureAlert && "threadId" in patch.failureAlert) &&
    moved(false);
  if (!moveDestination && !moveAlert) {
    return undefined;
  }
  const move = { alert: Boolean(moveAlert), destination: Boolean(moveDestination) };
  applyFailureThreadMove(job, move);
  return move;
}

function resolveFailureAlertChannel(channel: unknown, to?: string): CronMessageChannel | undefined {
  const normalized = normalizeOptionalLowercaseString(channel);
  if (normalized && normalized !== "last") {
    return normalizeAnyChannelId(normalized) ?? normalized;
  }
  return normalizeOptionalLowercaseString(resolveTargetPrefixedChannel(to)) ?? normalized;
}

function normalizeFailureAlertRecipient(channel: CronMessageChannel, to: string): string {
  try {
    return normalizeTargetForProvider(channel, to) ?? to;
  } catch {
    // Invalid loaded targets are distinct routes; they must not block run finalization.
    return to;
  }
}

function clampPositiveInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const floored = Math.floor(value);
  return floored >= 1 ? floored : fallback;
}

function clampNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const floored = Math.floor(value);
  return floored >= 0 ? floored : fallback;
}

function hasFailureRepairOwner(
  job: Partial<Pick<CronJob, "owner" | "payload" | "schedule">>,
): boolean {
  return Boolean(
    job.owner?.sessionKey?.trim() &&
    job.payload &&
    job.payload.kind !== "command" &&
    job.schedule &&
    job.schedule.kind !== "on-exit" &&
    job.schedule.kind !== "stream",
  );
}

/** Resolves effective failure-alert policy from job config, delivery defaults, and global cron config. */
export function resolveFailureAlert(
  state: {
    deps: Pick<
      CronJobPolicyContext["deps"],
      "cronConfig" | "defaultAgentId" | "resolveDefaultAgentId"
    >;
    preparedFailureAlert?: CronJobPolicyContext["preparedFailureAlert"];
  },
  job: Pick<CronJob, "delivery" | "failureAlert"> &
    Partial<
      Pick<
        CronJob,
        "id" | "owner" | "payload" | "schedule" | "agentId" | "sessionKey" | "sessionTarget"
      >
    > &
    Partial<Pick<CronStoredJob, "createdActor" | "directFailureAlert">>,
): ResolvedFailureAlert | null {
  const prepared = state.preparedFailureAlert;
  if (prepared) {
    if (prepared.jobId !== job.id) {
      throw new Error("cron: prepared failure-alert policy does not match the job");
    }
    return prepared.value;
  }
  const defaults = resolveCronDeliveryDefaultsScope(
    state.deps.cronConfig,
    job,
    state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId,
  );
  // The owner's agent route replaces the global route fields; tuning stays global.
  const globalConfig = resolveCronFailureAlertDefaults(defaults);
  const jobConfig = job.failureAlert === false ? undefined : job.failureAlert;

  if (job.failureAlert === false) {
    return null;
  }
  if (!jobConfig && globalConfig?.enabled === false) {
    return null;
  }
  const hasJobRoute = Boolean(
    jobConfig &&
    (jobConfig.channel !== undefined ||
      jobConfig.to !== undefined ||
      jobConfig.accountId !== undefined ||
      jobConfig.threadId !== undefined ||
      jobConfig.mode !== undefined),
  );
  const alternateRoute = resolveFailureDestination(
    job,
    globalConfig,
    hasJobRoute ? jobConfig : undefined,
  );
  const primaryRoute = hasCanonicalCronDeliveryMode(job.delivery)
    ? resolveCronDeliveryPlan(job, defaults)
    : undefined;
  const primaryAnnounceRoute =
    primaryRoute?.mode === "announce" && primaryRoute.requested ? primaryRoute : undefined;
  const explicitlyConfigured = jobConfig !== undefined || globalConfig !== undefined;
  // An owned job has a conversation to notify even without an external route.
  if (
    !alternateRoute &&
    !primaryAnnounceRoute &&
    !explicitlyConfigured &&
    !hasFailureRepairOwner(job)
  ) {
    return null;
  }
  const configuredMode =
    jobConfig?.mode ?? (jobConfig?.channel ? "announce" : undefined) ?? globalConfig?.mode;
  const route =
    alternateRoute ??
    (configuredMode === "webhook" && explicitlyConfigured
      ? {
          mode: "webhook",
          to: normalizeOptionalString(jobConfig?.to ?? globalConfig?.to),
          accountId: normalizeOptionalString(jobConfig?.accountId ?? globalConfig?.accountId),
        }
      : primaryAnnounceRoute);
  const mode = (route?.mode ?? configuredMode) === "webhook" ? "webhook" : "announce";
  const primaryChannel = primaryAnnounceRoute
    ? (resolveFailureAlertChannel(primaryAnnounceRoute.channel, primaryAnnounceRoute.to) ?? "last")
    : undefined;
  const hasAnnounceRouteSelector =
    jobConfig?.channel !== undefined ||
    jobConfig?.to !== undefined ||
    job.delivery?.failureDestination?.channel !== undefined ||
    job.delivery?.failureDestination?.to !== undefined ||
    globalConfig?.channel !== undefined ||
    globalConfig?.to !== undefined;
  const hasAlertRouteSelector =
    hasAnnounceRouteSelector ||
    jobConfig?.accountId !== undefined ||
    job.delivery?.failureDestination?.accountId !== undefined ||
    globalConfig?.accountId !== undefined;
  const channel =
    mode === "announce" && !hasAnnounceRouteSelector && primaryChannel
      ? primaryChannel
      : (resolveFailureAlertChannel(route?.channel, route?.to) ?? "last");
  const routeUsesPrimaryChannel =
    mode === "announce" && primaryAnnounceRoute !== undefined && channel === primaryChannel;
  const to =
    normalizeOptionalString(route?.to) ??
    (routeUsesPrimaryChannel ? primaryAnnounceRoute?.to : undefined);
  const primaryRecipientMatches =
    primaryAnnounceRoute !== undefined &&
    mode === "announce" &&
    channel === primaryChannel &&
    (to === primaryAnnounceRoute.to ||
      (to !== undefined &&
        primaryAnnounceRoute.to !== undefined &&
        normalizeFailureAlertRecipient(channel, to) ===
          normalizeFailureAlertRecipient(channel, primaryAnnounceRoute.to)));
  const accountId =
    normalizeOptionalString(route?.accountId) ??
    (primaryRecipientMatches ? primaryAnnounceRoute?.accountId : undefined);
  // Preserve legacy thread inheritance when no explicit failure thread is set.
  const primaryThreadFallbackMatches =
    primaryRecipientMatches &&
    accountId === primaryAnnounceRoute?.accountId &&
    (alternateRoute === null ||
      !job.delivery?.failureDestination ||
      primaryAnnounceRoute?.threadId == null ||
      jobConfig?.to !== undefined);
  const threadId =
    job.directFailureAlert &&
    primaryRecipientMatches &&
    !alternateRoute?.to &&
    jobConfig?.threadId == null &&
    job.delivery?.failureDestination?.threadId == null
      ? primaryAnnounceRoute?.threadId
      : mode === "announce"
        ? (normalizeOptionalThreadValue(route?.threadId) ??
          (primaryThreadFallbackMatches ? primaryAnnounceRoute?.threadId : undefined))
        : undefined;
  const primaryRouteMatches =
    primaryRecipientMatches &&
    accountId === primaryAnnounceRoute?.accountId &&
    normalizeOptionalStringifiedId(threadId) ===
      normalizeOptionalStringifiedId(primaryAnnounceRoute?.threadId);
  const inheritsPrimaryTarget = primaryRouteMatches && !hasAlertRouteSelector;

  return {
    after: clampPositiveInt(jobConfig?.after ?? globalConfig?.after, DEFAULT_FAILURE_ALERT_AFTER),
    cooldownMs: clampNonNegativeInt(
      jobConfig?.cooldownMs ?? globalConfig?.cooldownMs,
      DEFAULT_FAILURE_ALERT_COOLDOWN_MS,
    ),
    channel,
    to,
    mode,
    accountId,
    target: inheritsPrimaryTarget ? primaryAnnounceRoute?.target : undefined,
    directPolicy: inheritsPrimaryTarget ? primaryAnnounceRoute?.directPolicy : undefined,
    threadId,
    includeSkipped: jobConfig?.includeSkipped ?? globalConfig?.includeSkipped ?? false,
    alternateRoute: alternateRoute !== null && !primaryRouteMatches,
  };
}

type FailureAlertIncident = NonNullable<CronJob["state"]["failureAlertIncident"]>;
/** One notification-worthy failure: its dedupe signature and recovery scope. */
type FailureAlertSignal = Required<FailureAlertIncident>;

/** Dedupe policy of the agent-session notice for a job that has no failure-alert route. */
const AGENT_SESSION_NOTICE: ResolvedFailureAlert = {
  channel: "last",
  mode: "announce",
  after: 1,
  cooldownMs: DEFAULT_FAILURE_ALERT_COOLDOWN_MS,
  includeSkipped: false,
  alternateRoute: false,
};

/** The run could not sign in to its provider: no usable account, or one that needs a new login. */
function isSignInFailure(reason: FailoverReason | undefined): boolean {
  return reason === "auth" || reason === "auth_permanent";
}

function deliveryOutcomeLine(state: CronJob["state"], delivery?: CronDeliveryTrace): string[] {
  // A primary send receipt or resolved route identifies the channel that got a message.
  // An intended route alone can name a missed destination, but cannot prove a send.
  const resolved = delivery?.resolved;
  const channel = findChatChannelLabel(
    state.lastDeliveryStatus === "delivered"
      ? (delivery?.receipts?.[0]?.channel ?? (resolved?.ok ? resolved.channel : undefined))
      : (resolved?.channel ?? delivery?.intended?.channel),
  );
  switch (state.lastDeliveryStatus) {
    case "delivered":
      return [channel ? `This run sent a message to ${channel}.` : "This run sent a message."];
    case "not-delivered":
      if (state.deliverySuppressionReason === "silent") {
        return ["The run chose to send no reply."];
      }
      return [
        channel
          ? `No message from this run reached ${channel}.`
          : "The scheduled message wasn't delivered.",
      ];
    case "unknown":
      return [
        channel
          ? `OpenClaw couldn't confirm whether a message reached ${channel}.`
          : "OpenClaw couldn't confirm whether a message was delivered.",
      ];
    default:
      return [];
  }
}

function buildFailureAlertPayload(params: {
  job: CronJob;
  error?: string;
  errorReason?: FailoverReason;
  failureNotificationDetail?: CronFailureNotificationDetail;
  consecutiveErrors: number;
  delivery?: CronDeliveryTrace;
  route: ResolvedFailureAlert;
  status: "error" | "skipped";
  localProviderUnavailable?: boolean;
  userTimezone?: string;
}) {
  const safeJobName = params.job.name || params.job.id;
  const errorReason = params.status === "error" ? params.errorReason : undefined;
  // Keep alert bodies compact because they may route through chat channels
  // with notification previews and provider-specific message limits.
  const statusVerb = params.status === "skipped" ? "skipped" : "failed";
  const detailLabel = params.status === "skipped" ? "Skip reason" : "Last error";
  const detailLines =
    params.route.mode === "webhook"
      ? [
          ...(errorReason ? [`Cause: ${errorReason}`] : []),
          `${detailLabel}: ${truncateUtf16Safe(params.error?.trim() || "unknown reason", 200)}`,
        ]
      : params.localProviderUnavailable
        ? [
            "Cause: the local model provider is unreachable.",
            "Start the provider or check its configured endpoint in automation history.",
            isJobEnabled(params.job) && params.job.state.nextRunAtMs !== undefined
              ? "OpenClaw will check again on a later scheduled run."
              : "After restoring the provider, use Run Now or reschedule this automation.",
          ]
        : cronFailureDetailLines(errorReason, params.failureNotificationDetail);
  // A provider's rate limit can hold the next run for days; say when it is.
  const nextRunAtMs = params.job.state.nextRunAtMs;
  const nextRunTimestamp =
    errorReason === "rate_limit" && isJobEnabled(params.job) && nextRunAtMs !== undefined
      ? formatZonedTimestamp(new Date(nextRunAtMs), {
          timeZone: resolveUserTimezone(params.userTimezone),
        })
      : undefined;
  const text = [
    params.consecutiveErrors > 1
      ? `Automation "${safeJobName}" ${statusVerb} ${params.consecutiveErrors} times in a row`
      : `Automation "${safeJobName}" ${statusVerb}`,
    ...detailLines,
    ...(nextRunTimestamp ? [`Next run: ${nextRunTimestamp}`] : []),
    ...(params.status === "error" && params.route.mode !== "webhook"
      ? deliveryOutcomeLine(params.job.state, params.delivery)
      : []),
  ].join("\n");
  const signInFailure = params.status === "error" && isSignInFailure(errorReason);
  const oauthRefreshFailure = params.error ? classifyOAuthRefreshFailure(params.error) : null;
  const providerLoginRecovery = signInFailure
    ? buildProviderLoginRecovery({
        provider: normalizeOptionalString(oauthRefreshFailure?.provider),
        oauthReason: oauthRefreshFailure?.reason,
      })
    : undefined;
  // A recurring job keeps its schedule: the next run after sign-in uses the new account.
  const signInHint = signInFailure
    ? [
        providerLoginRecovery?.hint ?? AUTH_INVALID_TOKEN_USER_TEXT,
        ...(isJobEnabled(params.job) && params.job.state.nextRunAtMs !== undefined
          ? ["OpenClaw will check again on a later scheduled run."]
          : []),
      ].join("\n")
    : undefined;
  const payload: ReplyPayload = {
    text: signInHint ? `${text}\n${signInHint}` : text,
    ...(providerLoginRecovery ? { presentation: providerLoginRecovery.presentation } : {}),
  };

  return payload;
}

function startFailureNotification(job: CronJob): void {
  job.state.lastFailureNotificationId = randomUUID();
  job.state.lastFailureNotificationDelivered = undefined;
  job.state.lastFailureNotificationDeliveryStatus = "unknown";
  job.state.lastFailureNotificationDeliveryError = undefined;
}

function startFailureAlertCycle(job: CronJob, incident: FailureAlertSignal, now: number): void {
  startFailureNotification(job);
  job.state.lastFailureAlertAtMs = now;
  const current = job.state.failureAlertIncident;
  job.state.failureAlertIncident = {
    signature: incident.signature,
    scope: current?.scope === "run" ? "run" : incident.scope,
  };
}

function requestFailureNotification(
  state: CronJobPolicyContext,
  job: CronJob,
  alertConfig: ResolvedFailureAlert,
  incident: FailureAlertSignal,
  previousAlertNotDelivered = false,
): false | "new" | "retry" {
  const now = state.deps.nowMs();
  const lastAlert = job.state.lastFailureAlertAtMs;
  // Cooldown is stored on job state so process restarts and service reloads do
  // not spam operators. Future timestamps cannot prove a recent prior alert.
  const sinceLastAlert =
    typeof lastAlert === "number" && lastAlert <= now ? now - lastAlert : Infinity;
  const sameFailure = job.state.failureAlertIncident?.signature === incident.signature;
  const quietMs = sameFailure
    ? Math.max(SAME_FAILURE_REMINDER_MS, alertConfig.cooldownMs)
    : Math.max(0, alertConfig.cooldownMs);
  if (sinceLastAlert < quietMs) {
    if (!sameFailure || !previousAlertNotDelivered) {
      return false;
    }
    startFailureNotification(job);
    return "retry";
  }
  startFailureAlertCycle(job, incident, now);
  return "new";
}

function failureRecoveryScope(
  detail?: CronFailureNotificationDetail,
): FailureAlertIncident["scope"] {
  return detail?.kind === "script-failure" && detail.source === "trigger" ? "trigger" : "run";
}

function recordUnresolvedFailure(job: CronJob, detail?: CronFailureNotificationDetail): void {
  const scope = failureRecoveryScope(detail);
  const incident = (job.state.failureAlertIncident ??= { scope });
  if (scope === "run") {
    incident.scope = "run";
  }
}

function failureIncident(params: {
  status: "error" | "skipped" | "delivery";
  error?: string;
  errorReason?: FailoverReason;
  failureNotificationDetail?: CronFailureNotificationDetail;
  route: ResolvedFailureAlert;
}): FailureAlertSignal {
  // Classified causes ignore changing provider prose; unknown errors stay private.
  const cause = params.errorReason ?? params.failureNotificationDetail ?? params.error?.trim();
  const scope = failureRecoveryScope(params.failureNotificationDetail);
  return {
    signature: sha256Hex(
      JSON.stringify([
        params.status,
        scope,
        cause,
        params.route.mode,
        params.route.channel,
        params.route.to,
        params.route.accountId,
        params.route.threadId,
        ...(params.route.target !== undefined ? [params.route.target] : []),
      ]),
    ),
    scope,
  };
}

/**
 * Emits one failure notice when threshold, best-effort, and cooldown policy allow it.
 * A job owned by a conversation sends the notice to that conversation's agent, which fixes
 * the problem or tells the user; other jobs alert their route directly.
 */
function maybeEmitFailureAlert(
  state: CronJobPolicyContext,
  params: {
    job: CronStoredJob;
    alertConfig: ResolvedFailureAlert | null;
    status: "error" | "skipped";
    error?: string;
    errorReason?: FailoverReason;
    failureNotificationDetail?: CronFailureNotificationDetail;
    runAtMs: number;
    consecutiveCount: number;
    delivery?: CronDeliveryTrace;
    terminalOneShot?: boolean;
    previousAlertNotDelivered?: boolean;
    deferredNotifications: DeferredCronNotifications;
  },
): void {
  const localProviderUnavailable =
    params.status === "skipped" &&
    params.job.state.lastDiagnostics?.entries.some((entry) => entry.source === "model-preflight");
  if (
    params.status === "skipped" &&
    !params.alertConfig?.includeSkipped &&
    !localProviderUnavailable
  ) {
    return;
  }
  recordUnresolvedFailure(params.job, params.failureNotificationDetail);
  // A one-shot's final failure is its last outcome: its notice ignores the threshold and cooldown.
  const terminal = params.terminalOneShot === true;
  const alertConfig = params.alertConfig;
  if (!alertConfig) {
    // A job with no alert route, owner or alert config still tells its agent session that it
    // waits for a sign-in, the reach the signed-out-account notice had. The notice shares the
    // failure-alert incident dedupe, so one outage sends it once; a one-shot's final failure is
    // its last chance to say so.
    if (
      params.status === "error" &&
      isSignInFailure(params.errorReason) &&
      (terminal || isJobEnabled(params.job)) &&
      params.job.failureAlert !== false &&
      resolveCronFailureAlertDefaults(
        resolveCronDeliveryDefaultsScope(
          state.deps.cronConfig,
          params.job,
          state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId,
        ),
      )?.enabled !== false
    ) {
      const incident = failureIncident({ ...params, route: AGENT_SESSION_NOTICE });
      if (terminal) {
        startFailureAlertCycle(params.job, incident, state.deps.nowMs());
      } else if (!requestFailureNotification(state, params.job, AGENT_SESSION_NOTICE, incident)) {
        return;
      }
      params.deferredNotifications.push({
        kind: "auto-disabled",
        job: cronNotificationJob(params.job),
        text: [
          `⚠️ Automation "${params.job.name || params.job.id}" could not run: no account is signed in for its model.`,
          terminal
            ? "This one-time run has ended; sign in, then run it again."
            : "It stays scheduled and runs again by itself once an account is signed in.",
          AUTH_INVALID_TOKEN_USER_TEXT,
        ].join("\n"),
      });
    }
    return;
  }
  if (!terminal && params.consecutiveCount < alertConfig.after) {
    return;
  }
  // Best-effort delivery suppresses inherited alert noise, not an independently
  // configured job alert that the operator explicitly requested.
  if (params.job.delivery?.bestEffort === true && !params.job.failureAlert) {
    return;
  }
  // Destination selectors express alert-only intent; policy or mode-only overrides
  // still go to the owner conversation. Do not infer intent from resolved routes.
  const hasJobFailureDestination = [
    params.job.failureAlert,
    params.job.delivery?.failureDestination,
  ].some(
    (route) =>
      route &&
      (route.channel !== undefined ||
        route.to !== undefined ||
        route.threadId !== undefined ||
        route.accountId !== undefined),
  );
  let plainOnly = params.failureNotificationDetail?.kind === "human-owner-unavailable";
  const ownerConversation =
    !params.job.directFailureAlert &&
    !hasJobFailureDestination &&
    (terminal || alertConfig.mode === "announce") &&
    params.status === "error" &&
    !plainOnly &&
    // Command jobs and on-exit or stream schedules are operator-only, so they alert as before.
    hasFailureRepairOwner(params.job) &&
    (terminal || isJobEnabled(params.job));
  // One repair request per failure streak: it goes out only while no notice was sent since the
  // last success, and the incident then carries the repair signature.
  const repairPending = params.job.state.failureAlertIncident?.signature === REPAIR_SIGNATURE;
  const repair =
    ownerConversation &&
    !isSignInFailure(params.errorReason) &&
    (terminal || params.job.state.lastFailureAlertAtMs === undefined);
  const incident = repair
    ? { signature: REPAIR_SIGNATURE, scope: failureRecoveryScope(params.failureNotificationDetail) }
    : failureIncident({ ...params, route: alertConfig });
  if (terminal || (repairPending && !repair)) {
    // The retries' earlier notice shares this incident signature; the final outcome is still news.
    // After a repair request, a failing run means the repair did not work: the user hears now.
    // Accepted edge: a job that runs again before its repair turn ends alerts the user meanwhile.
    startFailureAlertCycle(params.job, incident, state.deps.nowMs());
  } else {
    const notification = requestFailureNotification(
      state,
      params.job,
      alertConfig,
      incident,
      params.previousAlertNotDelivered,
    );
    if (!notification) {
      return;
    }
    plainOnly ||= notification === "retry";
  }
  const job = cronNotificationJob(params.job);
  const alert: Extract<CronNotificationIntent, { kind: "failure-alert" }> = {
    kind: "failure-alert",
    ...(plainOnly ? { plainOnly: true as const } : {}),
    job,
    payload: buildFailureAlertPayload({
      job: params.job,
      error: params.error,
      errorReason: params.errorReason,
      failureNotificationDetail: params.failureNotificationDetail,
      consecutiveErrors: params.consecutiveCount,
      delivery: params.delivery,
      route: alertConfig,
      status: params.status,
      localProviderUnavailable,
      userTimezone: state.deps.resolveUserTimezone?.(),
    }),
    runAtMs: params.runAtMs,
    route: alertConfig,
  };
  if (repair) {
    // If the owner turn cannot start, the user still gets the plain alert.
    params.deferredNotifications.push({
      kind: "failure-repair",
      job,
      fallback: alert,
      text: buildCronFailureRepairBrief({
        job: params.job,
        consecutiveErrors: params.consecutiveCount,
        error: params.error,
        errorReason: params.errorReason,
        runAtMs: params.runAtMs,
        terminal,
      }),
    });
    return;
  }
  if (ownerConversation && isSignInFailure(params.errorReason) && !plainOnly) {
    // The owner conversation gets the plain notice directly: a repair turn would usually run
    // on the same signed-out account.
    params.deferredNotifications.push({
      kind: "auto-disabled",
      job,
      text: alert.payload.text ?? "",
    });
    return;
  }
  params.deferredNotifications.push(alert);
}

/**
 * Resolves the incident after execution succeeds. Recovery is visible in run history and
 * job state only: a working automation just works, so no notification is sent. Clearing
 * the incident and cooldown lets the next failure alert again.
 */
export function resolveFailureIncident(job: CronJob, opts?: { triggerOnly?: boolean }): void {
  const incident = job.state.failureAlertIncident;
  if (!incident || (opts?.triggerOnly && incident.scope !== "trigger")) {
    return;
  }
  delete job.state.failureAlertIncident;
  job.state.lastFailureAlertAtMs = undefined;
}

/** Finalizes execution or required-delivery alerts after scheduling policy settles. */
export function finalizeCronFailureNotifications(
  state: CronJobPolicyContext,
  params: {
    job: CronJob;
    alertConfig: ResolvedFailureAlert | null;
    result: {
      status: "ok" | "error" | "skipped";
      error?: string;
      failureNotificationDetail?: CronFailureNotificationDetail;
      errorClassification?: CronRunErrorClassification;
      delivery?: CronDeliveryTrace;
      startedAt: number;
    };
    completionStatus: CronCompletionStatus;
    terminalOneShot?: boolean;
    /** A quick re-run for a provider outage is scheduled; alert/repair wait for its outcome. */
    pendingTransientRetry?: boolean;
    previousAlertNotDelivered?: boolean;
    replay?: boolean;
    deferredNotifications: DeferredCronNotifications;
  },
): void {
  if (params.result.status === "ok" && params.completionStatus === "succeeded") {
    resolveFailureIncident(params.job);
    return;
  }
  if (params.result.errorClassification?.kind === "aborted") {
    return;
  }
  recordUnresolvedFailure(params.job, params.result.failureNotificationDetail);
  // Replay repairs incident state but never requests a historical notification.
  if (params.replay) {
    return;
  }
  if (
    (params.result.status === "error" || params.result.status === "skipped") &&
    !params.pendingTransientRetry
  ) {
    maybeEmitFailureAlert(state, {
      job: params.job,
      alertConfig: params.alertConfig,
      status: params.result.status,
      error: params.result.error,
      errorReason: params.job.state.lastErrorReason,
      failureNotificationDetail: params.result.failureNotificationDetail,
      runAtMs: params.result.startedAt,
      delivery: params.result.delivery,
      consecutiveCount:
        (params.result.status === "skipped"
          ? params.job.state.consecutiveSkipped
          : params.job.state.consecutiveErrors) ?? 0,
      terminalOneShot: params.terminalOneShot,
      previousAlertNotDelivered: params.previousAlertNotDelivered,
      deferredNotifications: params.deferredNotifications,
    });
  } else if (
    params.result.status === "ok" &&
    params.completionStatus === "failed" &&
    params.job.state.lastDeliveryStatus === "not-delivered" &&
    params.alertConfig?.alternateRoute
  ) {
    const notification = requestFailureNotification(
      state,
      params.job,
      params.alertConfig,
      failureIncident({
        status: "delivery",
        error: params.job.state.lastDeliveryError,
        errorReason: params.job.state.lastErrorReason,
        route: params.alertConfig,
      }),
      params.previousAlertNotDelivered,
    );
    if (!notification) {
      return;
    }
    const job = cronNotificationJob(params.job);
    const route = params.alertConfig;
    const detailLines =
      route.mode === "webhook"
        ? [
            `Last error: ${truncateUtf16Safe(params.job.state.lastDeliveryError?.trim() || "unknown reason", 200)}`,
          ]
        : cronFailureDetailLines(params.job.state.lastErrorReason);
    const payload: ReplyPayload = {
      text: [`Automation "${job.name || job.id}" delivery failed`, ...detailLines].join("\n"),
    };
    params.deferredNotifications.push({
      kind: "failure-alert",
      ...(notification === "retry" ? { plainOnly: true as const } : {}),
      job,
      payload,
      runAtMs: params.result.startedAt,
      route,
    });
  }
}
