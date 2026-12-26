import { parseAgentSessionKey } from "../routing/session-key.js";
import { resolveFailureAlert } from "./service/failure-alerts.js";
import type { CronStoredJob } from "./types.js";
import { normalizeHttpWebhookUrl } from "./webhook-url.js";

function isExternalAnnounce(route: { channel?: string; to?: string; accountId?: string }): boolean {
  const channel = route.channel?.trim().toLowerCase();
  const to = route.to?.trim();
  return Boolean(
    channel &&
    channel !== "last" &&
    channel !== "webchat" &&
    channel !== "internal" &&
    route.accountId?.trim() &&
    to &&
    !/^(?:session|agent):/i.test(to),
  );
}

function standaloneParent(job: CronStoredJob) {
  const source = job.operatorSource?.source;
  const sourceSession = source?.kind !== "gateway" ? source : undefined;
  const parent =
    job.sourceConversation ??
    (sourceSession && {
      sessionKey: sourceSession.sessionKey,
      ...(sourceSession.sessionId ? { sessionId: sourceSession.sessionId } : {}),
      ...(sourceSession.lifecycleRevision
        ? { lifecycleRevision: sourceSession.lifecycleRevision }
        : {}),
    });
  if (parent) {
    return parent;
  }
  const sessionKey =
    (job.scheduledToolPolicy?.mode === "account"
      ? job.scheduledToolPolicy.ownerSessionKey
      : undefined) ??
    job.owner?.sessionKey ??
    job.sessionKey;
  return sessionKey ? { sessionKey } : undefined;
}

function supportsStandaloneRun(job: Pick<CronStoredJob, "payload" | "schedule" | "sessionTarget">) {
  return (
    ["at", "every", "cron"].includes(job.schedule.kind) &&
    (job.payload.kind === "agentTurn" || job.payload.kind === "script") &&
    (job.sessionTarget === "isolated" || job.sessionTarget === "current")
  );
}

function hasRestrictedAuthority(job: CronStoredJob): boolean {
  return Boolean(
    job.operatorSource?.source.snapshot.participationCeiling ||
    job.runtimeAuthority ||
    job.runtimeAuthorityRecoveryRequired ||
    job.inferenceBinding ||
    job.toolsAllowExecTargetRequirement?.recoveryRequired,
  );
}

export function canOfferStandalone(job: CronStoredJob): boolean {
  return (
    supportsStandaloneRun(job) &&
    !job.pluginCommand &&
    !job.openClawIdSuspension &&
    !job.ownerTransferPending &&
    !job.useTransferredOwnerAccount &&
    !hasRestrictedAuthority(job) &&
    (job.sessionTarget === "current" || Boolean(standaloneParent(job)))
  );
}

export function assertStandaloneCronDefinition(
  job: Pick<
    CronStoredJob,
    | "payload"
    | "schedule"
    | "delivery"
    | "failureAlert"
    | "sessionTarget"
    | "agentId"
    | "createdActor"
  >,
  deps: Parameters<typeof resolveFailureAlert>[0]["deps"] = {},
): void {
  if (!supportsStandaloneRun(job)) {
    throw new TypeError(
      "Standalone automations require a time-based script or agent turn in an isolated session.",
    );
  }
  const { delivery } = job;
  if (
    !delivery ||
    delivery.target !== undefined ||
    (delivery.mode !== "none" &&
      !(delivery.mode === "webhook" && normalizeHttpWebhookUrl(delivery.to)) &&
      !(delivery.mode === "announce" && isExternalAnnounce(delivery)))
  ) {
    throw new TypeError(
      "Choose no delivery, a webhook URL, or an explicit external channel and destination with a fixed account before making this automation standalone.",
    );
  }
  const failureRoute = resolveFailureAlert({ deps }, job);
  if (
    failureRoute &&
    !(failureRoute.mode === "webhook"
      ? normalizeHttpWebhookUrl(failureRoute.to)
      : isExternalAnnounce(failureRoute))
  ) {
    throw new TypeError(
      "Choose a webhook or an external failure destination with a fixed account, or turn off failure alerts before making this automation standalone.",
    );
  }
}

export function applyStandaloneCronJob(
  job: CronStoredJob,
  deps?: Parameters<typeof resolveFailureAlert>[0]["deps"],
): void {
  if (
    job.state.runningAtMs !== undefined ||
    job.state.runningReceiptId ||
    job.state.restartResume
  ) {
    throw new TypeError(
      "Wait for this automation's current run to finish before making it standalone.",
    );
  }
  if (job.pluginCommand || job.openClawIdSuspension) {
    throw new TypeError("This automation cannot be made standalone.");
  }
  if (
    !job.ownerProfileId ||
    job.pendingOwnerProfileId ||
    job.ownerTransferPending ||
    job.useTransferredOwnerAccount
  ) {
    throw new TypeError(
      "Making an automation standalone requires a human owner and no ownership transfer.",
    );
  }

  if (hasRestrictedAuthority(job)) {
    throw new TypeError(
      "This automation has restricted execution authority that cannot be detached. Create a standalone automation and authorize it separately.",
    );
  }
  const parent = standaloneParent(job);
  if (!parent && job.sessionTarget !== "current") {
    throw new TypeError("This automation is not linked to a conversation.");
  }
  if (parent) {
    job.originalConversation ??= { ...parent };
  }
  const sessionAgentId = parseAgentSessionKey(job.sessionKey)?.agentId;
  if (!job.agentId && sessionAgentId) {
    job.agentId = sessionAgentId;
  }
  if (job.owner?.agentId) {
    job.owner = { agentId: job.owner.agentId };
  } else {
    delete job.owner;
  }
  assertStandaloneCronDefinition(job, deps);
  job.sessionTarget = "isolated";
  delete job.sessionKey;
  delete job.sourceConversation;
  delete job.skillLibrarySelections;
  delete job.scheduledToolPolicy;
  delete job.operatorSource;
  delete job.toolsAllowProvenance;
}
