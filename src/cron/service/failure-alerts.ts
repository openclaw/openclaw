import { randomUUID } from "node:crypto";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  normalizeOptionalStringifiedId,
  normalizeOptionalThreadValue,
} from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveUserTimezone } from "../../agents/date-time.js";
import type { FailoverReason } from "../../agents/failover/signal.js";
import { AUTH_INVALID_TOKEN_USER_TEXT } from "../../agents/failover/user-copy.js";
import { buildProviderLoginRecovery } from "../../auto-reply/provider-login-recovery.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { deliveryRoutesShareConversation } from "../../channels/conversation-resolution.js";
import { findChatChannelLabel } from "../../channels/ids.js";
import { loadOptionalBundledChannelPublicArtifact } from "../../channels/plugins/optional-public-artifact.js";
import { resolveChannelPluginRegistration } from "../../channels/plugins/registry.js";
import { normalizeAnyChannelId } from "../../channels/registry-normalize.js";
import { MAX_AUTOMATION_CHECKS } from "../../config/cron-limits.js";
import {
  operatorRefusalGuidance,
  readOperatorRefusalCause,
} from "../../gateway/operator-refusal.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { formatZonedTimestamp } from "../../infra/format-time/format-datetime.js";
import { resolveTargetPrefixedChannel } from "../../infra/outbound/channel-target-prefix.js";
import { normalizeTargetForProvider } from "../../infra/outbound/target-normalization.js";
import { DEFAULT_ACCOUNT_ID } from "../../routing/account-id.js";
import type { AutomationChecks } from "../automation-checks-schema.js";
import {
  resolveCronDeliveryDefaultsScope,
  resolveCronDeliveryFields,
  resolveCronFailureAlertDefaults,
} from "../delivery-defaults.js";
import {
  resolveCronDeliveryAccountRoute,
  resolveCronDeliveryPlan,
  resolveCronPlanChannel,
  resolveFailureDestination,
  withKnownLastChannel,
} from "../delivery-plan.js";
import type { CronReportDestination } from "../delivery-target-validation.js";
import { isCronTimeoutErrorText } from "../execution-error-constants.js";
import { cronFailureDetailLines, cronRefusalDetail } from "../failure-notification-text.js";
import { cronRefusalHashInput } from "../host-refusal.js";
import { resolveCronAuthRecovery } from "../run-auth-recovery.js";
import { SCHEDULED_PARENT_UNAVAILABLE_ERROR } from "../scheduled-occurrence.js";
import { formatCronScriptFailure } from "../script-failure.js";
import { hasCanonicalCronDeliveryMode } from "../store/delivery-codec.js";
import type { CronRunEventPlan } from "../store/runtime-worker.types.js";
import type {
  CronAuthRecovery,
  CronCompletionStatus,
  CronDeliveryTrace,
  CronFailureAlert,
  CronFailureNotificationDelivery,
  CronFailureNotificationDetail,
  CronJob,
  CronJobPatch,
  CronMessageChannel,
  CronRunErrorClassification,
  CronStoredJob,
} from "../types.js";
import { normalizeHttpWebhookUrl } from "../webhook-url.js";
import {
  clearRetargetedCronDeliveryAccount,
  mergeCronDelivery,
  mergeCronFailureAlert,
  sameFailureAlertRecipient,
} from "./delivery-merge.js";
import {
  type FailureAlertIncident,
  inFailureAlertCooldown,
  OWNER_TOLD_SIGNATURE,
  renewalInCooldown,
  reserveRenewalNotice,
} from "./failure-alert-state.js";
import { buildCronFailureRepairBrief } from "./failure-repair-brief.js";
import { failureDeliveryIntent } from "./jobs-declarative.js";
import { isJobEnabled } from "./jobs-scheduling.js";
import {
  cronNotificationJob,
  type CronNotificationIntent,
  type CronSessionNotice,
  type FailureAlertTargetMatches,
  type ResolvedFailureAlert,
} from "./notification-intents.js";
import type { CronJobPolicyContext, DeferredCronNotifications } from "./state.js";

const DEFAULT_FAILURE_ALERT_AFTER = 1;
const DEFAULT_FAILURE_ALERT_COOLDOWN_MS = 60 * 60_000;
const REJECTED_API_KEY_HINT =
  "Check or replace the provider’s API key under Models in the OpenClaw app.";
const ONE_TIME_RUN_ENDED = "This one-time run has ended.";
const REPAIR_SIGNATURE = "owner-repair";
const PARENT_UNAVAILABLE_TRIGGER_ERROR = formatCronScriptFailure(
  "trigger",
  "internal_error",
  SCHEDULED_PARENT_UNAVAILABLE_ERROR,
);
const LEGACY_PARENT_UNAVAILABLE_TRIGGER_ERROR = formatCronScriptFailure(
  "trigger",
  "internal_error",
  "I did not run this automation. Its conversation is unavailable. Recreate the automation from a chat that still has access.",
);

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

function resolveFailureAlertChannel(channel: unknown, to?: string): CronMessageChannel | undefined {
  const normalized = normalizeOptionalLowercaseString(channel);
  if (normalized && normalized !== "last") {
    return normalizeAnyChannelId(normalized) ?? normalized;
  }
  return normalizeOptionalLowercaseString(resolveTargetPrefixedChannel(to)) ?? normalized;
}

function matchFailureAlertTarget(
  channel: CronMessageChannel,
  primary: Pick<ResolvedFailureAlert, "to" | "threadId">,
  to: string | undefined,
  threadId: string | number | undefined,
  decided: FailureAlertTargetMatches | undefined,
  loadedChannelsOnly: boolean | undefined,
) {
  const key = JSON.stringify([channel, primary.to, primary.threadId, to, threadId]);
  if (decided && Object.hasOwn(decided, key)) {
    return decided[key] ?? undefined;
  }
  if (
    loadedChannelsOnly &&
    resolveChannelPluginRegistration(channel, { loadedOnly: true })?.origin !== "bundled"
  ) {
    return undefined;
  }
  const match = decideFailureAlertTarget(channel, primary, to, threadId);
  if (decided) {
    decided[key] = match ?? null;
  }
  return match;
}

function decideFailureAlertTarget(
  channel: CronMessageChannel,
  primary: Pick<ResolvedFailureAlert, "to" | "threadId">,
  to: string | undefined,
  threadId: string | number | undefined,
): "conversation" | "recipient" | undefined {
  if (to === primary.to && threadId === primary.threadId) {
    return "conversation";
  }
  if (!to || !primary.to) {
    return to === primary.to ? "recipient" : undefined;
  }
  const routes = {
    left: { to: primary.to, threadId: primary.threadId, transport: true },
    right: { to, threadId, transport: true },
  };
  let configuredMatch: boolean | undefined;
  try {
    const transport:
      | {
          configuredDeliveryTargetsMatch?: (
            params: Pick<Parameters<typeof deliveryRoutesShareConversation>[0], "left" | "right">,
          ) => boolean | undefined;
        }
      | undefined = loadOptionalBundledChannelPublicArtifact({
      channelId: channel,
      artifactBasename: "thread-binding-api.js",
    });
    configuredMatch = transport?.configuredDeliveryTargetsMatch?.(routes);
  } catch {
    configuredMatch = undefined;
  }
  try {
    if (configuredMatch || deliveryRoutesShareConversation({ channel, ...routes })) {
      return "conversation";
    }
    const recipient = normalizeTargetForProvider(channel, to) ?? to;
    return recipient === (normalizeTargetForProvider(channel, primary.to) ?? primary.to)
      ? "recipient"
      : undefined;
  } catch {
    return to === primary.to ? "recipient" : undefined;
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

function withoutUnroutableWebhook<T extends { mode?: string; to?: string; accountId?: string }>(
  route: T | undefined,
  hasWebhookUrl: boolean,
): T | undefined {
  if (route?.mode !== "webhook" || normalizeOptionalString(route.to) || hasWebhookUrl) {
    return route;
  }
  const routable = { ...route };
  delete routable.mode;
  delete routable.to;
  delete routable.accountId;
  return routable;
}

export function decideFailureAlertTargets(
  deps: Parameters<typeof resolveFailureAlert>[0]["deps"],
  jobs: readonly Parameters<typeof resolveFailureAlert>[1][],
): FailureAlertTargetMatches {
  const failureAlertTargetMatches: FailureAlertTargetMatches = {};
  for (const job of jobs) {
    resolveFailureAlert({ deps, failureAlertTargetMatches, loadedChannelsOnly: true }, job);
  }
  return failureAlertTargetMatches;
}

type SelectedFailureAlert = Omit<ResolvedFailureAlert, "channel"> & {
  channel?: CronMessageChannel;
};

export function isFailureAlertEnabled(
  cronConfig: CronJobPolicyContext["deps"]["cronConfig"],
  failureAlert: CronJob["failureAlert"],
): boolean {
  return (
    failureAlert !== false && (Boolean(failureAlert) || cronConfig?.failureAlert?.enabled !== false)
  );
}

export function resolveFailureAlert(
  state: Parameters<typeof resolveFailureAlertRoute>[0] & {
    preparedFailureAlert?: CronJobPolicyContext["preparedFailureAlert"];
  },
  job: Parameters<typeof resolveFailureAlertRoute>[1],
  resolvedPrimary?: CronDeliveryTrace["resolved"],
  primaryWebhookReportsRun = true,
): ResolvedFailureAlert | null {
  const prepared = state.preparedFailureAlert;
  if (prepared) {
    if (prepared.jobId !== job.id) {
      throw new Error("cron: prepared failure-alert policy does not match the job");
    }
    return prepared.value;
  }
  if (!isFailureAlertEnabled(state.deps.cronConfig, job.failureAlert)) {
    return null;
  }
  const route = resolveFailureAlertRoute(state, job, resolvedPrimary, primaryWebhookReportsRun);
  return route ? { ...route, channel: route.channel ?? "last" } : null;
}

const failureRouteFields = ["channel", "to", "accountId", "threadId", "mode"] as const;

export function hasCronFailureAlertRoute(
  alert: CronJob["failureAlert"],
  retained?: CronFailureAlert,
) {
  return Boolean(
    alert &&
    failureRouteFields.some((field) => alert[field] !== undefined) &&
    (!retained || failureRouteFields.some((field) => alert[field] !== retained[field])),
  );
}

export function resolveFailureAlertRoute(
  state: {
    deps: Pick<
      CronJobPolicyContext["deps"],
      "cronConfig" | "defaultAgentId" | "resolveDefaultAgentId"
    >;
    failureAlertTargetMatches?: FailureAlertTargetMatches;
    loadedChannelsOnly?: boolean;
  },
  job: Pick<CronJob, "delivery" | "failureAlert"> &
    Partial<
      Pick<
        CronJob,
        "id" | "owner" | "payload" | "schedule" | "agentId" | "sessionKey" | "sessionTarget"
      >
    > &
    Partial<Pick<CronStoredJob, "createdActor">>,
  resolvedPrimary?: CronDeliveryTrace["resolved"],
  primaryWebhookReportsRun = true,
): SelectedFailureAlert | null {
  const defaults = resolveCronDeliveryDefaultsScope(
    state.deps.cronConfig,
    job,
    state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId,
  );
  const globalDefaults = resolveCronFailureAlertDefaults(defaults);
  const jobAlert = job.failureAlert === false ? undefined : job.failureAlert;
  const hasWebhookUrl = [
    globalDefaults?.to,
    jobAlert?.to,
    job.delivery?.failureDestination?.to,
  ].some((to) => normalizeHttpWebhookUrl(to) !== null);
  const globalConfig = withoutUnroutableWebhook(globalDefaults, hasWebhookUrl);
  const jobConfig = withoutUnroutableWebhook(jobAlert, hasWebhookUrl);
  const failureDestination = withoutUnroutableWebhook(
    job.delivery?.failureDestination,
    hasWebhookUrl,
  );
  const routedJob =
    job.delivery && failureDestination !== job.delivery.failureDestination
      ? { ...job, delivery: { ...job.delivery, failureDestination } }
      : job;

  const alternateRoute = resolveFailureDestination(
    routedJob,
    globalConfig,
    hasCronFailureAlertRoute(jobConfig) ? jobConfig : undefined,
  );
  const primaryFields = hasCanonicalCronDeliveryMode(job.delivery)
    ? resolveCronDeliveryFields(job, defaults)
    : undefined;
  const primaryRoute = primaryFields ? resolveCronPlanChannel(primaryFields) : undefined;
  const primaryAnnounceRoute =
    primaryRoute?.mode === "announce" && primaryRoute.requested ? primaryRoute : undefined;
  const explicitlyConfigured = jobConfig !== undefined || globalConfig !== undefined;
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
    alternateRoute?.channel !== undefined || alternateRoute?.to !== undefined;
  const hasAlertRouteSelector = hasAnnounceRouteSelector || alternateRoute?.accountId !== undefined;
  const selectedChannel =
    mode === "announce" && !hasAnnounceRouteSelector && primaryAnnounceRoute && primaryFields
      ? resolveFailureAlertChannel(primaryFields.channel, primaryFields.to)
      : resolveFailureAlertChannel(alternateRoute?.channel, alternateRoute?.to);
  const channel =
    mode === "announce" && !hasAnnounceRouteSelector && primaryChannel
      ? primaryChannel
      : (resolveFailureAlertChannel(route?.channel, route?.to) ?? "last");
  const routeUsesPrimaryChannel =
    mode === "announce" && primaryAnnounceRoute !== undefined && channel === primaryChannel;
  const to =
    normalizeOptionalString(route?.to) ??
    (routeUsesPrimaryChannel ? primaryAnnounceRoute?.to : undefined);
  // Suppress only after resolving overrides.
  if (
    primaryWebhookReportsRun &&
    mode === "webhook" &&
    primaryRoute?.mode === "webhook" &&
    to === primaryRoute.to
  ) {
    return null;
  }
  const explicitThread =
    mode === "announce" ? normalizeOptionalThreadValue(route?.threadId) : undefined;
  const match = routeUsesPrimaryChannel
    ? matchFailureAlertTarget(
        channel,
        primaryAnnounceRoute,
        to,
        explicitThread,
        state.failureAlertTargetMatches,
        state.loadedChannelsOnly,
      )
    : undefined;
  const accountId =
    normalizeOptionalString(route?.accountId) ??
    (match ? primaryAnnounceRoute?.accountId : undefined);
  const sameAccount = accountId === primaryAnnounceRoute?.accountId;
  const primaryThreadFallbackMatches =
    match &&
    sameAccount &&
    (alternateRoute === null ||
      !failureDestination ||
      (hasDirectAlertTopic(job) && !failureDestination.to) ||
      (!hasAnnounceRouteSelector && !Object.hasOwn(failureDestination, "threadId")) ||
      primaryAnnounceRoute?.threadId == null ||
      jobConfig?.to !== undefined);
  const threadId =
    explicitThread ?? (primaryThreadFallbackMatches ? primaryAnnounceRoute?.threadId : undefined);
  const resolvedAccountId =
    primaryAnnounceRoute &&
    resolvedPrimary?.ok === true &&
    normalizeOptionalString(resolvedPrimary.channel) &&
    normalizeOptionalString(resolvedPrimary.to)
      ? (normalizeOptionalString(resolvedPrimary.accountId) ?? DEFAULT_ACCOUNT_ID)
      : undefined;
  const primaryRouteMatches =
    (resolvedAccountId === undefined
      ? sameAccount
      : (accountId ?? resolvedAccountId) === resolvedAccountId) &&
    (match === "conversation" ||
      (match === "recipient" &&
        normalizeOptionalStringifiedId(threadId) ===
          normalizeOptionalStringifiedId(primaryAnnounceRoute?.threadId)));
  const inheritsPrimaryTarget = primaryRouteMatches && !hasAlertRouteSelector;
  const standaloneRecipient =
    jobConfig?.to !== undefined ||
    (to === undefined && (jobConfig?.channel !== undefined || jobConfig?.accountId !== undefined));
  const usesNestedRecipient =
    mode === "announce" && failureDestination !== undefined && !standaloneRecipient;

  return {
    after: clampPositiveInt(jobConfig?.after ?? globalConfig?.after, DEFAULT_FAILURE_ALERT_AFTER),
    cooldownMs: clampNonNegativeInt(
      jobConfig?.cooldownMs ?? globalConfig?.cooldownMs,
      DEFAULT_FAILURE_ALERT_COOLDOWN_MS,
    ),
    channel: selectedChannel,
    to,
    mode,
    accountId,
    target: inheritsPrimaryTarget ? primaryAnnounceRoute?.target : undefined,
    directPolicy:
      inheritsPrimaryTarget || usesNestedRecipient ? job.delivery?.directPolicy : undefined,
    threadId,
    includeSkipped: jobConfig?.includeSkipped ?? globalConfig?.includeSkipped ?? false,
    alternateRoute: alternateRoute !== null && !primaryRouteMatches,
  };
}

function asAnnouncement(job: CronStoredJob): CronStoredJob {
  return job.delivery?.mode === "none"
    ? { ...job, delivery: { ...job.delivery, mode: "announce" } }
    : job;
}

function hasDirectAlertTopic(job: Pick<CronJob, "delivery">) {
  const destination = job.delivery?.failureDestination;
  return destination?.mode === "announce" && Object.hasOwn(destination, "threadId");
}

export function prepareDeclaredFailureAlert(
  state: Parameters<typeof resolveFailureAlert>[0],
  previous: CronStoredJob,
  next: CronStoredJob,
) {
  const { delivery, failureAlert: original } = next;
  const prior = previous.delivery?.failureDestination;
  if (!original) {
    return undefined;
  }
  const before = original.threadId != null && resolveFailureAlert(state, asAnnouncement(previous));
  if (before && before.channel === "last" && before.to && before.to === delivery?.to) {
    return undefined;
  }
  const candidate = { ...next, failureAlert: { ...original } };
  retargetFailureDelivery(state, previous, candidate, { delivery });
  const { failureAlert } = candidate;
  const unpinned = !hasJobFailureDestination({ ...next, failureAlert }, "announce");
  const mainEvent = next.sessionTarget === "main" && next.payload.kind !== "agentTurn";
  if (!delivery || (mainEvent && delivery.mode !== "webhook")) {
    return unpinned && hasFailureRepairOwner(next) ? undefined : { failureAlert };
  }
  const bare =
    prior && !prior.channel && !prior.to && !prior.accountId && prior.threadId === undefined;
  const carry = bare && unpinned && Object.hasOwn(prior, "threadId");
  if (carry && !prior.mode && delivery.threadId != null) {
    const after = resolveFailureAlert(state, asAnnouncement(candidate));
    if (after && sameFailureAlertRecipient(delivery, after)) {
      return { failureAlert: { ...failureAlert, threadId: delivery.threadId } };
    }
  }
  const failureDestination = carry ? prior : candidate.delivery?.failureDestination;
  return failureDestination
    ? { failureAlert, delivery: { ...delivery, failureDestination } }
    : { failureAlert };
}

function nestedFailureMode(
  state: Parameters<typeof resolveFailureAlertRoute>[0],
  job: CronStoredJob,
) {
  return resolveFailureAlertRoute(
    state,
    { ...asAnnouncement(job), failureAlert: {} },
    undefined,
    false,
  )?.mode;
}

export function resolveFailureReportSnapshotPlan(
  state: Parameters<typeof resolveFailureAlertRoute>[0],
  previous: CronStoredJob | undefined,
  next: CronStoredJob,
  requested: CronJobPatch,
) {
  const destination = next.delivery?.failureDestination;
  if (
    requested.delivery?.failureDestination?.mode !== "announce" ||
    !destination ||
    (!previous && next.delivery?.mode !== "announce") ||
    destination.to ||
    next.delivery?.target === "owner" ||
    (next.failureAlert &&
      (next.failureAlert.mode === "announce" ||
        next.failureAlert.channel ||
        next.failureAlert.to)) ||
    (previous && resolveFailureAlertRoute(state, previous, undefined, false)?.mode !== "webhook")
  ) {
    return undefined;
  }
  const defaults = resolveCronDeliveryDefaultsScope(
    state.deps.cronConfig,
    next,
    state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId,
  );
  const inherited = resolveCronFailureAlertDefaults(defaults);
  const staleSelectors =
    inherited?.mode === "webhook" &&
    !normalizeHttpWebhookUrl(inherited.to) &&
    !Object.hasOwn(destination, "to") &&
    ((inherited.channel && !Object.hasOwn(destination, "channel")) ||
      (inherited.threadId !== undefined && !Object.hasOwn(destination, "threadId")));
  const selected = resolveFailureAlertRoute(state, next, undefined, false);
  const keepsWebhook = selected?.mode === "webhook";
  if (keepsWebhook && next.failureAlert && next.failureAlert.mode === "webhook") {
    return undefined;
  }
  const report = resolveCronDeliveryPlan(next, defaults);
  const onlyIfEmbedded =
    (Boolean(destination.channel) && destination.channel !== "last") ||
    (!keepsWebhook && !staleSelectors);
  if (
    onlyIfEmbedded &&
    (!previous ||
      requested.delivery.failureDestination.threadId !== null ||
      report.mode !== "announce" ||
      !report.to ||
      selected?.to !== report.to ||
      !selected.channel ||
      selected.channel === "last" ||
      selected.channel !== report.channel)
  ) {
    return undefined;
  }
  if (report.mode !== "announce") {
    throw new TypeError(
      "cron failure destination requires an active report route or an explicit chat destination when switching from webhook to announce",
    );
  }
  return {
    ...report,
    onlyIfEmbedded,
    accountId: Object.hasOwn(destination, "accountId")
      ? destination.accountId
      : onlyIfEmbedded
        ? selected?.accountId
        : report.accountId,
    threadId: Object.hasOwn(destination, "threadId") ? destination.threadId : report.threadId,
  };
}

export function applyFailureReportSnapshot(
  job: CronStoredJob,
  report: CronReportDestination | null,
  declared = job.delivery,
) {
  if (!report) {
    return;
  }
  const delivery = job.delivery;
  if (!delivery?.failureDestination) {
    throw new Error("cron: failure report snapshot has no destination");
  }
  job.delivery = {
    ...delivery,
    failureDestination: { ...delivery.failureDestination, mode: "announce", ...report },
  };
  if (job.declarationKey && declared) {
    job.failureDeliveryIntent = failureDeliveryIntent(job, declared);
  }
}

export function retargetCronDelivery(
  state: Parameters<typeof resolveFailureAlert>[0],
  stored: CronStoredJob,
  next: CronStoredJob,
  requested: CronJobPatch,
  lastChannel?: string,
) {
  const previous = withKnownLastChannel(stored, next, lastChannel);
  let patch = requested;
  if (
    requested.delivery &&
    next.delivery?.accountId &&
    clearRetargetedCronDeliveryAccount(
      next.delivery,
      requested.delivery,
      resolveCronDeliveryAccountRoute(previous),
      resolveCronDeliveryAccountRoute(next),
    )
  ) {
    patch = { ...requested, delivery: { ...requested.delivery, accountId: null } };
  }
  return { previous, patch: retargetFailureDelivery(state, previous, next, patch) };
}

function retargetFailureDelivery(
  state: Parameters<typeof resolveFailureAlert>[0],
  previous: CronStoredJob,
  next: CronStoredJob,
  requested: CronJobPatch,
): CronJobPatch {
  let patch = requested;
  const destination = next.delivery?.failureDestination;
  const nested = requested.delivery?.failureDestination;
  function clearAccount(key: "failureDestination" | "failureAlert") {
    const destinationOnly = key === "failureDestination";
    const route = destinationOnly ? destination : next.failureAlert;
    const change = destinationOnly ? nested : requested.failureAlert;
    if (!route || !route.accountId) {
      return false;
    }
    const resolve = (job: CronStoredJob) => {
      const report = asAnnouncement(job);
      return resolveFailureAlert(state, destinationOnly ? { ...report, failureAlert: {} } : report);
    };
    const before = resolve(previous);
    const after = resolve(next);
    return clearRetargetedCronDeliveryAccount(route, change || {}, before, after, true);
  }
  const clearNested = clearAccount("failureDestination");
  const clearAlert = clearAccount("failureAlert");
  if (clearAlert) {
    patch = { ...patch, failureAlert: { ...requested.failureAlert, accountId: null } };
  }
  let nestedBefore: ReturnType<typeof nestedFailureMode>;
  if ((nested || "agentId" in requested || "sessionKey" in requested) && destination) {
    nestedBefore = nestedFailureMode(state, previous);
    const after = destination.mode ?? nestedFailureMode(state, next);
    if (nestedBefore !== after) {
      if (
        (!nested || !("to" in nested)) &&
        destination.to !== undefined &&
        (after !== "webhook" || !normalizeHttpWebhookUrl(destination.to))
      ) {
        delete destination.to;
      }
      if ((!nested || !("threadId" in nested)) && destination.threadId !== undefined) {
        delete destination.threadId;
      }
      if (nestedBefore === "webhook") {
        for (const field of ["channel", "accountId"] as const) {
          if ((!nested || !(field in nested)) && destination[field] !== undefined) {
            delete destination[field];
          }
        }
      }
    }
  }
  const alert = patch.failureAlert;
  const selectsJobChat = alert && alert.mode === "announce";
  const before =
    (previous.failureAlert && next.failureAlert) || nested?.mode === "announce" || selectsJobChat
      ? resolveFailureAlertRoute(state, previous, undefined, false)?.mode
      : undefined;
  if (previous.failureAlert && next.failureAlert) {
    const after = resolveFailureAlertRoute(state, next, undefined, false)?.mode;
    const changedTransport = before !== after;
    const clearedUnroutableWebhook =
      previous.failureAlert.mode === "webhook" &&
      next.failureAlert.mode !== "webhook" &&
      before === "announce" &&
      after === "announce";
    if (changedTransport || clearedUnroutableWebhook) {
      const failureAlert: CronJobPatch["failureAlert"] = { ...alert };
      if (
        changedTransport &&
        (!alert || !("to" in alert)) &&
        next.failureAlert.to !== undefined &&
        (after !== "webhook" || !normalizeHttpWebhookUrl(next.failureAlert.to))
      ) {
        failureAlert.to = null;
      }
      if (
        changedTransport &&
        (!alert || !("threadId" in alert)) &&
        next.failureAlert.threadId !== undefined
      ) {
        failureAlert.threadId = null;
      }
      if (before === "webhook" || clearedUnroutableWebhook) {
        for (const field of ["channel", "accountId"] as const) {
          if (
            (field === "accountId" || !clearedUnroutableWebhook) &&
            (!alert || !(field in alert)) &&
            next.failureAlert[field] !== undefined
          ) {
            failureAlert[field] = null;
          }
        }
      }
      next.failureAlert = mergeCronFailureAlert(next.failureAlert, failureAlert);
      patch = { ...patch, failureAlert };
    }
  }
  const jobSwitch = selectsJobChat && before === "webhook";
  const selectsOwner =
    nested?.mode === "announce" &&
    next.delivery?.target === "owner" &&
    !destination?.to &&
    (before === "webhook" || requested.delivery?.target === "owner");
  const nestedSwitch =
    nested?.mode === "announce" &&
    (nestedBefore === "webhook" || before === "webhook") &&
    (nested.to === null ||
      next.delivery?.mode !== "announce" ||
      (nested.channel && nested.channel !== "last") ||
      (next.failureAlert && next.failureAlert.mode === "announce") ||
      before === "announce");
  if ((jobSwitch || nestedSwitch || selectsOwner) && next.delivery && nested !== null) {
    const defaults = resolveCronDeliveryDefaultsScope(
      state.deps.cronConfig,
      next,
      state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId,
    );
    const inherited = resolveCronFailureAlertDefaults(defaults);
    if (
      inherited?.mode === "webhook" &&
      ![inherited.to, destination?.to, next.failureAlert && next.failureAlert.to].some((to) =>
        normalizeHttpWebhookUrl(to),
      )
    ) {
      for (const field of ["channel", "threadId"] as const) {
        if (inherited[field] !== undefined && !Object.hasOwn(destination ?? {}, field)) {
          (next.delivery.failureDestination ??= {})[field] = undefined;
        }
      }
    }
  }

  const direct =
    (clearNested || clearAlert) &&
    next.delivery &&
    hasFailureRepairOwner(next) &&
    !hasJobFailureDestination(next, "announce");
  if (clearNested || direct) {
    const failureDestination = {
      ...nested,
      ...(clearNested ? { accountId: null } : {}),
      ...(direct ? { mode: "announce" as const, threadId: null } : {}),
    };
    next.delivery = mergeCronDelivery(next.delivery, { failureDestination }, "announce");
    patch = { ...patch, delivery: { ...requested.delivery, failureDestination } };
  }

  const { delivery = {} } = patch;
  const nestedTopic = !destination?.to && destination?.threadId !== undefined;
  if (
    previous.delivery?.mode === "webhook" ||
    next.delivery?.mode === "webhook" ||
    ((!next.failureAlert || next.failureAlert.threadId === undefined) && !nestedTopic) ||
    (patch.failureAlert && "threadId" in patch.failureAlert) ||
    (delivery.failureDestination && "threadId" in delivery.failureDestination) ||
    (!("to" in delivery || "channel" in delivery || "mode" in delivery || "target" in delivery) &&
      !("agentId" in patch || "sessionKey" in patch || "sessionTarget" in patch))
  ) {
    return patch;
  }
  const announcement = asAnnouncement(next);
  const resolveRoute = (job: CronStoredJob) => {
    const route = resolveFailureAlertRoute(state, asAnnouncement(job));
    return route ? { ...route, channel: route.channel ?? "last" } : null;
  };
  const previousAnnouncement = resolveRoute(previous);
  const after = resolveRoute(next);
  if (
    after?.mode !== "announce" ||
    previousAnnouncement?.mode === "webhook" ||
    (previousAnnouncement && sameFailureAlertRecipient(previousAnnouncement, after))
  ) {
    return patch;
  }
  const defaults = resolveCronDeliveryDefaultsScope(
    state.deps.cronConfig,
    announcement,
    state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId,
  );
  const primary = resolveCronDeliveryPlan(announcement, defaults);
  if (primary.mode !== "announce" || !sameFailureAlertRecipient(primary, after)) {
    return patch;
  }
  const threadId = next.delivery?.threadId ?? null;
  let result = patch;
  if (next.failureAlert && next.failureAlert.threadId !== undefined) {
    const failureAlert = { ...patch.failureAlert, threadId };
    next.failureAlert = mergeCronFailureAlert(next.failureAlert, failureAlert);
    result = { ...patch, failureAlert };
    if (!nestedTopic && (threadId !== null || destination?.to)) {
      return result;
    }
  }
  const failureDestination = {
    ...delivery.failureDestination,
    ...(threadId === null && hasFailureRepairOwner(next) ? { mode: "announce" as const } : {}),
    threadId,
  };
  next.delivery = mergeCronDelivery(next.delivery, { failureDestination }, "announce");
  return { ...result, delivery: { ...delivery, failureDestination } };
}

type FailureAlertSignal = Required<Pick<FailureAlertIncident, "scope" | "signature">>;

const AGENT_SESSION_NOTICE: ResolvedFailureAlert = {
  channel: "last",
  mode: "announce",
  after: 1,
  cooldownMs: DEFAULT_FAILURE_ALERT_COOLDOWN_MS,
  includeSkipped: false,
  alternateRoute: false,
};

function isSignInFailure(reason: FailoverReason | undefined): boolean {
  return reason === "auth" || reason === "auth_permanent";
}

function resolveFailureAlertAuthRecovery(
  reason: FailoverReason | undefined,
  error: string | undefined,
  job: CronJob,
  terminalAuthRecovery?: CronAuthRecovery,
) {
  const recovery = terminalAuthRecovery ?? resolveCronAuthRecovery(error);
  return {
    keyHint:
      recovery.kind === "api-key-rejected" &&
      (reason === "auth_permanent" || terminalAuthRecovery !== undefined)
        ? REJECTED_API_KEY_HINT
        : undefined,
    accountHint:
      recovery.kind === "no-usable-account"
        ? [
            "Check or add a provider account under Models in the OpenClaw app.",
            ...(job.schedule.kind !== "at" &&
            isJobEnabled(job) &&
            job.state.nextRunAtMs !== undefined
              ? ["This automation is still scheduled."]
              : []),
          ].join("\n")
        : undefined,
    login:
      recovery.kind === "oauth"
        ? buildProviderLoginRecovery({
            provider: normalizeOptionalString(recovery.provider),
            oauthReason: recovery.reason,
          })
        : undefined,
  };
}

function deliveryOutcomeLine(state: CronJob["state"], delivery?: CronDeliveryTrace): string[] {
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
  terminalAuthRecovery?: CronAuthRecovery;
  failureNotificationDetail?: CronFailureNotificationDetail;
  consecutiveErrors: number;
  delivery?: CronDeliveryTrace;
  route: ResolvedFailureAlert;
  status: "error" | "skipped";
  endedOneTime: boolean;
  localProviderUnavailable?: boolean;
  userTimezone?: string;
}) {
  const safeJobName = params.job.name || params.job.id;
  const errorReason = params.status === "error" ? params.errorReason : undefined;
  const signInFailure = isSignInFailure(errorReason);
  const recovery = signInFailure
    ? resolveFailureAlertAuthRecovery(
        errorReason,
        params.error,
        params.job,
        params.route.mode === "webhook" ? undefined : params.terminalAuthRecovery,
      )
    : undefined;
  const keyHint = params.route.mode === "webhook" ? undefined : recovery?.keyHint;
  const accountHint = params.route.mode === "webhook" ? undefined : recovery?.accountHint;
  const unconfirmedAuth = errorReason === "auth" && params.terminalAuthRecovery?.kind === "none";
  const providerLoginRecovery = recovery?.login;
  const payloadKind = params.job.payload.kind;
  const modelTarget =
    payloadKind === "agentTurn"
      ? "automation"
      : payloadKind === "systemEvent"
        ? "conversation"
        : undefined;
  const refusal = params.status === "error" ? readOperatorRefusalCause(params.error) : undefined;
  const statusVerb = params.status === "skipped" ? "skipped" : "failed";
  const detailLabel = params.status === "skipped" ? "Skip reason" : "Last error";
  const nextRunAtMs = params.job.state.nextRunAtMs;
  const nextRunTimestamp =
    errorReason === "rate_limit" && isJobEnabled(params.job) && nextRunAtMs !== undefined
      ? formatZonedTimestamp(new Date(nextRunAtMs), {
          timeZone: resolveUserTimezone(params.userTimezone),
        })
      : undefined;
  const refusalDetail = refusal && cronRefusalDetail(refusal, params.job);
  const errorText =
    refusalDetail && refusal?.startsWith("automation-owner-")
      ? params.error?.replace(operatorRefusalGuidance(refusal), refusalDetail)
      : params.error;
  const detailLines =
    params.route.mode === "webhook"
      ? [
          ...(errorReason || refusal ? [`Cause: ${errorReason ?? refusal}`] : []),
          ...(refusalDetail ? [refusalDetail] : []),
          `${detailLabel}: ${truncateUtf16Safe(errorText?.trim() || "unknown reason", 200)}`,
        ]
      : params.localProviderUnavailable
        ? [
            "Cause: the local model provider is unreachable.",
            "Start the provider or check its configured endpoint in automation history.",
            isJobEnabled(params.job) && params.job.state.nextRunAtMs !== undefined
              ? "OpenClaw will check again on a later scheduled run."
              : "After restoring the provider, use Run Now or reschedule and re-enable this automation.",
          ]
        : refusalDetail &&
            params.failureNotificationDetail?.kind !== "missing-creator-channel" &&
            params.failureNotificationDetail?.kind !== "sender-not-owner"
          ? [refusalDetail]
          : cronFailureDetailLines(
              keyHint || accountHint || unconfirmedAuth ? "auth_permanent" : errorReason,
              params.failureNotificationDetail,
              {
                modelTarget,
                endedOneTime: params.endedOneTime,
                latestRun: params.consecutiveErrors > 1 && modelTarget !== undefined,
                nextRunShown: nextRunTimestamp !== undefined,
                legacySetupTimeout:
                  errorReason === "timeout" &&
                  params.job.state.lastDiagnostics?.entries.some(
                    (entry) =>
                      entry.source === "cron-setup" && isCronTimeoutErrorText(entry.message),
                  ),
              },
            );
  const text = [
    params.consecutiveErrors > 1
      ? `Automation "${safeJobName}" ${statusVerb} ${params.consecutiveErrors} times in a row`
      : `Automation "${safeJobName}" ${statusVerb}`,
    ...detailLines,
    ...(params.endedOneTime && signInFailure && !refusal && params.route.mode !== "webhook"
      ? [ONE_TIME_RUN_ENDED]
      : []),
    ...(nextRunTimestamp ? [`Next run: ${nextRunTimestamp}`] : []),
    ...(params.status === "error" && params.route.mode !== "webhook"
      ? deliveryOutcomeLine(params.job.state, params.delivery)
      : []),
  ].join("\n");
  const accessHint =
    keyHint ??
    accountHint ??
    (signInFailure &&
    ((errorReason === "auth" && !unconfirmedAuth) ||
      providerLoginRecovery ||
      params.route.mode === "webhook")
      ? [
          providerLoginRecovery?.hint ??
            (params.route.mode === "webhook"
              ? AUTH_INVALID_TOKEN_USER_TEXT
              : "Check the provider account under Models in the OpenClaw app."),
          ...(isJobEnabled(params.job) && params.job.state.nextRunAtMs !== undefined
            ? ["OpenClaw will check again on a later scheduled run."]
            : []),
        ].join("\n")
      : undefined);
  const payload: ReplyPayload = {
    text: accessHint ? `${text}\n${accessHint}` : text,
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
  const streak = current?.signature?.split("~")[1];
  job.state.failureAlertIncident = {
    // Starting a routed alert must not reset either private reminder.
    ...(current?.renewalOutcomes ? { renewalOutcomes: current.renewalOutcomes } : {}),
    signature: streak ? `${incident.signature}~${streak}` : incident.signature,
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
  const sameFailure =
    job.state.failureAlertIncident?.signature?.split("~")[0] === incident.signature;
  if (
    inFailureAlertCooldown(now, job.state.lastFailureAlertAtMs, sameFailure, alertConfig.cooldownMs)
  ) {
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
  return detail && "source" in detail && detail.source === "trigger" ? "trigger" : "run";
}

function recordUnresolvedFailure(
  job: CronJob,
  detail?: CronFailureNotificationDetail,
): FailureAlertIncident {
  const scope = failureRecoveryScope(detail);
  const incident = (job.state.failureAlertIncident ??= { scope });
  if (scope === "run") {
    incident.scope = "run";
  }
  return incident;
}

function failureIncident(params: {
  status: "error" | "skipped" | "delivery";
  error?: string;
  errorReason?: FailoverReason;
  failureNotificationDetail?: CronFailureNotificationDetail;
  route: ResolvedFailureAlert;
}): FailureAlertSignal {
  const cause =
    params.errorReason ?? params.failureNotificationDetail ?? cronFailureHashInput(params.error);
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

function cronFailureHashInput(
  error: string | undefined,
  detail?: CronFailureNotificationDetail,
): string | undefined {
  // The typed script incident is already stable. Preserve legacy streak inputs without
  // changing the error stored in job state or history.
  if (detail?.kind === "script-failure" && detail.code === "internal_error" && error) {
    const prefix = formatCronScriptFailure(detail.source, detail.code, "");
    if (error.startsWith(prefix)) {
      if (error === PARENT_UNAVAILABLE_TRIGGER_ERROR) {
        return LEGACY_PARENT_UNAVAILABLE_TRIGGER_ERROR;
      }
      const message = error.slice(prefix.length).trimEnd();
      if (message === message.trimStart()) {
        const legacyMessage = cronRefusalHashInput(message);
        if (legacyMessage !== undefined && legacyMessage !== message) {
          return formatCronScriptFailure(detail.source, detail.code, legacyMessage);
        }
      }
    }
  }
  return cronRefusalHashInput(error);
}

function recordErrorStreak(
  incident: FailureAlertIncident,
  job: CronJob,
  result: { error?: string; failureNotificationDetail?: CronFailureNotificationDetail },
): number {
  const count = job.state.consecutiveErrors ?? 0;
  const [notified = "", streak = ""] = (incident.signature ?? "").split("~");
  const [streakCause, streakStart] = streak.split("@");
  const cause = sha256Hex(
    job.state.lastErrorReason ??
      cronFailureHashInput(result.error, result.failureNotificationDetail) ??
      "",
  );
  const kept = Number(streakStart);
  const base = streakCause === cause && kept < count ? kept : Math.max(0, count - 1);
  incident.signature = `${notified}~${cause}@${base}`;
  return count - base;
}

function hasJobFailureDestination(job: CronJob, mode: ResolvedFailureAlert["mode"]) {
  return [job.failureAlert, job.delivery?.failureDestination].some(
    (route) =>
      route &&
      !(route.mode === "webhook" && !normalizeOptionalString(route.to) && mode === "announce") &&
      (route.channel !== undefined ||
        route.to !== undefined ||
        route.threadId !== undefined ||
        (route === job.delivery?.failureDestination && hasDirectAlertTopic(job)) ||
        route.accountId !== undefined),
  );
}

function canRequestOwnerRepair(job: CronJob, alertConfig: ResolvedFailureAlert, terminal: boolean) {
  return (
    !hasJobFailureDestination(job, alertConfig.mode) &&
    (terminal || alertConfig.mode === "announce") &&
    hasFailureRepairOwner(job) &&
    (terminal || isJobEnabled(job))
  );
}

export function finalizeAutomationChecks(
  state: CronJobPolicyContext,
  job: CronJob,
  params: {
    checks?: AutomationChecks;
    triggerChecks?: AutomationChecks;
    scheduled: boolean;
    terminalOneShot?: boolean;
    result: { startedAt: number; endedAt: number };
    deferredNotifications: DeferredCronNotifications;
  },
): void {
  if (!params.checks?.length && !params.triggerChecks?.length) {
    return;
  }
  const terminal = params.terminalOneShot === true;
  const config = resolveFailureAlert(state, job);
  const eligible =
    config &&
    (!job.delivery?.bestEffort || job.failureAlert) &&
    canRequestOwnerRepair(job, config, terminal);
  if (!eligible && !job.state.checkFailures?.length) {
    return;
  }
  const failures = new Map((job.state.checkFailures ?? []).map((failure) => [failure.id, failure]));
  const broken = new Map<string, string>();
  const reports = [...(params.triggerChecks ?? []), ...(params.checks ?? [])];
  for (const check of reports) {
    if ("requestRepair" in check) {
      broken.set(check.id, check.requestRepair);
    }
  }
  if (params.scheduled) {
    for (const check of reports) {
      if ("verified" in check && !broken.has(check.id)) {
        failures.delete(check.id);
      }
    }
  }
  let repairId: string | undefined;
  const due: string[] = [];
  for (const id of broken.keys()) {
    const previous = failures.get(id);
    if (!eligible || previous?.repairId || (!previous && failures.size >= MAX_AUTOMATION_CHECKS)) {
      continue;
    }
    const count = (previous?.reports ?? 0) + 1;
    if (!terminal && count < config.after) {
      failures.set(id, { id, reports: count });
      continue;
    }
    repairId ??= randomUUID();
    failures.set(id, { ...previous, id, repairId });
    due.push(id);
  }
  if (failures.size) {
    job.state.checkFailures = [...failures.values()];
  } else {
    delete job.state.checkFailures;
  }
  if (repairId) {
    params.deferredNotifications.push({
      kind: "failure-repair",
      repairId,
      job: cronNotificationJob(job, params.result, "check"),
      text: buildCronFailureRepairBrief({
        job,
        consecutiveErrors: 0,
        error: due.map((id) => `${id}: ${broken.get(id)}`).join("\n"),
        checkIds: due,
        runAtMs: params.result.startedAt,
        terminal,
      }),
    });
  }
}

function maybeEmitFailureAlert(
  state: CronJobPolicyContext,
  params: {
    job: CronJob;
    alertConfig: ResolvedFailureAlert | null;
    status: "error" | "skipped";
    executionStarted?: boolean;
    error?: string;
    errorReason?: FailoverReason;
    terminalAuthRecovery?: CronAuthRecovery;
    failureNotificationDetail?: CronFailureNotificationDetail;
    result: { startedAt: number; endedAt: number };
    consecutiveCount: number;
    streakCount?: number;
    delivery?: CronDeliveryTrace;
    terminalOneShot?: boolean;
    hadPotentialSideEffects?: boolean;
    previousAlert?: CronFailureNotificationDelivery;
    deferredNotifications: DeferredCronNotifications;
    eventPlan?: CronRunEventPlan;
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
  const consecutiveCount = params.streakCount ?? params.consecutiveCount;
  const terminal = params.terminalOneShot === true;
  const endedOneTime = terminal && params.job.schedule.kind === "at";
  const senderNotOwner = params.failureNotificationDetail?.kind === "sender-not-owner";
  const alertsOff =
    params.job.failureAlert === false ||
    (!params.job.failureAlert &&
      resolveCronFailureAlertDefaults(
        resolveCronDeliveryDefaultsScope(
          state.deps.cronConfig,
          params.job,
          state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId,
        ),
      )?.enabled === false);
  const alertConfig: typeof params.alertConfig =
    senderNotOwner && !alertsOff
      ? { ...AGENT_SESSION_NOTICE, target: "owner", listedOwnerOnly: true, cooldownMs: 0 }
      : params.alertConfig;
  const missingCreatorChannel =
    params.failureNotificationDetail?.kind === "missing-creator-channel";
  // A private run outcome shares the incident and reminder policy. It neither
  // starts a delivery receipt nor consumes a configured alert at its threshold.
  const prior = params.job.state.failureAlertIncident;
  const now = state.deps.nowMs();
  const cooldownMs = (alertConfig ?? AGENT_SESSION_NOTICE).cooldownMs;
  const ownerIncident = missingCreatorChannel
    ? {
        ...failureIncident({ ...params, route: AGENT_SESSION_NOTICE }),
        cooldownMs: terminal ? undefined : cooldownMs,
      }
    : undefined;
  if (
    !alertConfig ||
    (!terminal && params.consecutiveCount < alertConfig.after) ||
    (params.job.delivery?.bestEffort === true && !params.job.failureAlert)
  ) {
    if (ownerIncident && params.eventPlan) {
      const alertInCooldown = inFailureAlertCooldown(
        now,
        params.job.state.lastFailureAlertAtMs,
        prior?.signature?.split("~")[0] === ownerIncident.signature,
        cooldownMs,
      );
      if (!terminal && alertInCooldown) {
        return;
      }
      const incident = recordUnresolvedFailure(params.job, params.failureNotificationDetail);
      const id = randomUUID();
      if (reserveRenewalNotice(incident, ownerIncident, id, now)) {
        params.eventPlan.renewalOutcomeId = id;
      }
      return;
    }
    if (
      !alertConfig &&
      params.status === "error" &&
      isSignInFailure(params.errorReason) &&
      (terminal || isJobEnabled(params.job)) &&
      !alertsOff
    ) {
      const incident = failureIncident({ ...params, route: AGENT_SESSION_NOTICE });
      if (terminal) {
        startFailureAlertCycle(params.job, incident, now);
      } else if (!requestFailureNotification(state, params.job, AGENT_SESSION_NOTICE, incident)) {
        return;
      }
      const { keyHint, accountHint, login } = resolveFailureAlertAuthRecovery(
        params.errorReason,
        params.error,
        params.job,
        params.terminalAuthRecovery,
      );
      const accessHint = keyHint ?? accountHint ?? login?.hint;
      params.deferredNotifications.push({
        kind: "auto-disabled",
        skipRepairAfterPost: true,
        job: cronNotificationJob(params.job, params.result),
        text: (params.terminalAuthRecovery !== undefined || params.errorReason === "auth_permanent"
          ? [
              `⚠️ Automation "${params.job.name || params.job.id}" failed.`,
              ...cronFailureDetailLines("auth_permanent"),
              ...(endedOneTime ? [ONE_TIME_RUN_ENDED] : []),
              ...(accessHint ? [accessHint] : []),
            ]
          : [
              `⚠️ Automation "${params.job.name || params.job.id}" could not run: no account is signed in for its model.`,
              terminal
                ? "This one-time run has ended; sign in, then run it again."
                : "It stays scheduled and runs again by itself once an account is signed in.",
              AUTH_INVALID_TOKEN_USER_TEXT,
            ]
        ).join("\n"),
      });
    }
    return;
  }
  let transportOnly =
    senderNotOwner || params.failureNotificationDetail?.kind === "human-owner-unavailable";
  const ownerConversation =
    params.status === "error" &&
    !transportOnly &&
    !params.hadPotentialSideEffects &&
    // A terminal job can ask for repair despite an inherited webhook.
    // For renewal, the resolved failure destination takes precedence.
    (!missingCreatorChannel || (alertConfig.mode === "announce" && !alertConfig.alternateRoute)) &&
    canRequestOwnerRepair(params.job, alertConfig, terminal);
  if (ownerConversation && ownerIncident && renewalInCooldown(prior, ownerIncident, now)) {
    return;
  }
  if (
    ownerConversation &&
    consecutiveCount > 1 &&
    prior?.signature?.split("~")[0] === OWNER_TOLD_SIGNATURE &&
    inFailureAlertCooldown(now, params.job.state.lastFailureAlertAtMs, true, cooldownMs)
  ) {
    return;
  }
  const repairPending = [REPAIR_SIGNATURE, OWNER_TOLD_SIGNATURE].includes(
    prior?.signature?.split("~")[0] ?? "",
  );
  const needsOwnerAction = isSignInFailure(params.errorReason) || missingCreatorChannel;
  const repair =
    ownerConversation &&
    !needsOwnerAction &&
    !(params.executionStarted === false && readOperatorRefusalCause(params.error)) &&
    (terminal || params.job.state.lastFailureAlertAtMs === undefined);
  const incident = repair
    ? { signature: REPAIR_SIGNATURE, scope: failureRecoveryScope(params.failureNotificationDetail) }
    : ownerConversation && ownerIncident
      ? ownerIncident
      : failureIncident({ ...params, route: alertConfig });
  if (
    senderNotOwner &&
    prior?.signature?.split("~")[0] === incident.signature &&
    params.previousAlert?.status !== "not-delivered"
  ) {
    return;
  }
  if (terminal || (repairPending && !repair)) {
    startFailureAlertCycle(params.job, incident, now);
  } else {
    const notification = requestFailureNotification(
      state,
      params.job,
      alertConfig,
      incident,
      params.previousAlert?.status === "not-delivered",
    );
    if (!notification) {
      return;
    }
    transportOnly ||= notification === "retry" && !missingCreatorChannel;
  }
  const job = cronNotificationJob(params.job, params.result);
  if (ownerIncident) {
    const current = recordUnresolvedFailure(params.job, params.failureNotificationDetail);
    current.renewalAlert = ownerIncident;
    // Only direct owner posts are certain here. Routed alerts reserve a notice
    // if delivery actually reaches the private conversation or needs a fallback.
    if (ownerConversation && job.state.lastFailureNotificationId) {
      reserveRenewalNotice(current, ownerIncident, job.state.lastFailureNotificationId, now);
    }
  }
  const ownerSignIn =
    ownerConversation &&
    needsOwnerAction &&
    !missingCreatorChannel &&
    alertConfig.target === "owner";
  transportOnly ||= ownerSignIn;
  const sessionNotice: CronSessionNotice = missingCreatorChannel
    ? { noticeMode: "owner-post" }
    : params.hadPotentialSideEffects || transportOnly
      ? { noticeMode: "post-or-queue" }
      : ownerConversation
        ? { skipRepairAfterPost: true }
        : {};
  const payloadFor = (route: ResolvedFailureAlert) =>
    buildFailureAlertPayload({
      job: params.job,
      error: params.error,
      errorReason: params.errorReason,
      terminalAuthRecovery: params.terminalAuthRecovery,
      failureNotificationDetail: params.failureNotificationDetail,
      consecutiveErrors: consecutiveCount,
      delivery: params.delivery,
      route,
      status: params.status,
      endedOneTime,
      localProviderUnavailable,
      userTimezone: state.deps.resolveUserTimezone?.(),
    });
  if (ownerConversation && needsOwnerAction && !transportOnly) {
    params.deferredNotifications.push({
      kind: "auto-disabled",
      ...sessionNotice,
      job,
      text: payloadFor(missingCreatorChannel ? AGENT_SESSION_NOTICE : alertConfig).text ?? "",
    });
    return;
  }
  const payload = payloadFor(alertConfig);
  const alert: Extract<CronNotificationIntent, { kind: "failure-alert" }> = {
    kind: "failure-alert",
    ...sessionNotice,
    ...(transportOnly && !params.hadPotentialSideEffects ? { skipSessionFallback: true } : {}),
    job,
    payload,
    ...(alertConfig.mode === "webhook"
      ? { ownerFallbackText: payloadFor(AGENT_SESSION_NOTICE).text }
      : {}),
    runAtMs: params.result.startedAt,
    route: ownerSignIn ? { ...alertConfig, listedOwnerOnly: "if-configured" } : alertConfig,
  };
  if (repair) {
    params.deferredNotifications.push({
      kind: "failure-repair",
      job,
      fallback: alert,
      text: buildCronFailureRepairBrief({
        job: params.job,
        consecutiveErrors: consecutiveCount,
        error: params.error,
        errorReason: params.errorReason,
        runAtMs: params.result.startedAt,
        previousFailureAlert: params.previousAlert,
        terminal,
      }),
    });
    return;
  }
  if (params.hadPotentialSideEffects) {
    const guidance =
      "This run may have made changes, so it was not retried. Check what changed. Run it again only if needed.";
    alert.payload.text = `${alert.payload.text}\n${guidance}`;
    if (alert.ownerFallbackText) {
      alert.ownerFallbackText += `\n${guidance}`;
    }
  }
  params.deferredNotifications.push(alert);
}

export function resolveFailureIncident(job: CronJob, opts?: { triggerOnly?: boolean }): void {
  const incident = job.state.failureAlertIncident;
  if (!incident || (opts?.triggerOnly && incident.scope !== "trigger")) {
    return;
  }
  delete job.state.failureAlertIncident;
  job.state.lastFailureAlertAtMs = undefined;
}

export function finalizeCronFailureNotifications(
  state: CronJobPolicyContext,
  params: {
    job: CronJob;
    alertConfig: ResolvedFailureAlert | null;
    result: {
      status: "ok" | "error" | "skipped";
      executionStarted?: boolean;
      error?: string;
      failureNotificationDetail?: CronFailureNotificationDetail;
      errorClassification?: CronRunErrorClassification;
      interruptedByRestart?: boolean;
      terminalAuthRecovery?: CronAuthRecovery;
      hadPotentialSideEffects?: boolean;
      delivery?: CronDeliveryTrace;
      startedAt: number;
      endedAt: number;
    };
    completionStatus: CronCompletionStatus;
    terminalOneShot?: boolean;
    pendingTransientRetry?: boolean;
    previousAlert?: CronFailureNotificationDelivery;
    replay?: boolean;
    deferredNotifications: DeferredCronNotifications;
    eventPlan?: CronRunEventPlan;
  },
): void {
  if (params.result.status === "ok" && params.completionStatus === "succeeded") {
    resolveFailureIncident(params.job);
    return;
  }
  const aborted = params.result.errorClassification?.kind === "aborted";
  if (aborted && !params.result.hadPotentialSideEffects) {
    return;
  }
  let streakCount: number | undefined;
  if (params.result.status !== "skipped") {
    const incident = recordUnresolvedFailure(params.job, params.result.failureNotificationDetail);
    if (params.result.status === "error") {
      streakCount =
        aborted || params.result.interruptedByRestart
          ? 1
          : recordErrorStreak(incident, params.job, params.result);
    }
  }
  if (params.replay) {
    return;
  }
  if (
    params.result.status === "error" &&
    params.previousAlert?.status === "unknown" &&
    params.alertConfig &&
    params.job.state.failureAlertIncident?.signature?.split("~")[0] ===
      failureIncident({
        status: "error",
        error: params.result.error,
        errorReason: params.job.state.lastErrorReason,
        failureNotificationDetail: params.result.failureNotificationDetail,
        route: params.alertConfig,
      }).signature
  ) {
    params.job.state.lastFailureNotificationDeliveryStatus = "unknown";
  }
  if (
    (params.result.status === "error" || params.result.status === "skipped") &&
    !params.pendingTransientRetry
  ) {
    maybeEmitFailureAlert(state, {
      eventPlan: params.eventPlan,
      job: params.job,
      alertConfig: params.alertConfig,
      status: params.result.status,
      executionStarted: params.result.executionStarted,
      error: params.result.error,
      errorReason: params.job.state.lastErrorReason,
      terminalAuthRecovery: params.result.terminalAuthRecovery,
      hadPotentialSideEffects: params.result.hadPotentialSideEffects,
      failureNotificationDetail: params.result.failureNotificationDetail,
      result: params.result,
      delivery: params.result.delivery,
      consecutiveCount: Math.max(
        (params.result.status === "skipped"
          ? params.job.state.consecutiveSkipped
          : params.job.state.consecutiveErrors) ?? 0,
        params.result.hadPotentialSideEffects ? 1 : 0,
      ),
      streakCount,
      terminalOneShot: params.terminalOneShot,
      previousAlert: params.previousAlert,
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
      params.previousAlert?.status === "not-delivered",
    );
    if (!notification) {
      return;
    }
    const job = cronNotificationJob(params.job, params.result);
    const route = params.alertConfig;
    const jobName = job.name || job.id;
    const ownerFallbackText = [
      `Automation “${jobName}” finished, but OpenClaw couldn’t deliver the result.`,
      ...cronFailureDetailLines(params.job.state.lastErrorReason),
    ].join("\n");
    const payload: ReplyPayload = {
      text:
        route.mode === "webhook"
          ? [
              `Automation "${jobName}" delivery failed`,
              `Last error: ${truncateUtf16Safe(params.job.state.lastDeliveryError?.trim() || "unknown reason", 200)}`,
            ].join("\n")
          : ownerFallbackText,
    };
    params.deferredNotifications.push({
      kind: "failure-alert",
      ...(notification === "retry" ? { skipSessionFallback: true } : {}),
      job,
      payload,
      ...(route.mode === "webhook" ? { ownerFallbackText } : {}),
      runAtMs: params.result.startedAt,
      route,
    });
  }
}
