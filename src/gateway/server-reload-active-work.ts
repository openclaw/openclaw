import { sleepWithAbort } from "@openclaw/retry";
import { createGatewayActiveWorkSnapshot } from "../infra/gateway-active-work.js";
import { resolveGatewayRestartDeferralTimeoutMs } from "../infra/restart-budget.js";
import { hasPluginLifecycleLeaseDemand } from "../plugins/plugin-lifecycle-lease.js";
import type { ChannelKind } from "./config-reload-plan.js";
import type { GatewayDeferredChannelReload } from "./config-reload-status.types.js";
import type { GatewayReloadHandlerParams } from "./server-reload-contracts.js";

const CHANNEL_RELOAD_DEFERRAL_POLL_MS = 500;
const CHANNEL_RELOAD_STILL_PENDING_WARN_MS = 30_000;

export function createGatewayActiveWorkTracker(options: {
  params: Pick<GatewayReloadHandlerParams, "logReload">;
  reloadSignal: AbortSignal;
}) {
  const { params, reloadSignal } = options;
  let deferredChannelReload:
    | {
        channels: ChannelKind[];
        publicationPending: boolean;
        isCurrent: () => boolean;
      }
    | undefined;
  const getDeferredChannelReloads = (): readonly GatewayDeferredChannelReload[] => {
    if (!deferredChannelReload || reloadSignal.aborted || !deferredChannelReload.isCurrent()) {
      return [];
    }
    const { channels, publicationPending } = deferredChannelReload;
    return channels.map((channel) => ({ channel, publicationPending }));
  };
  const getActiveCounts = () => createGatewayActiveWorkSnapshot().counts;
  const formatActiveDetails = (counts: ReturnType<typeof getActiveCounts>) => {
    const details = [
      [counts.queueSize, "operation(s)"],
      [counts.pendingReplies, "reply(ies)"],
      [counts.embeddedRuns, "embedded run(s)"],
      [counts.backgroundExecSessions, "background exec session(s)"],
      [counts.rootRequests, "gateway request(s)"],
      [counts.agentRuns, "admitted agent run(s)"],
      [counts.acpRuns, "ACP turn(s)"],
      [counts.mediaRuns, "media generation(s)"],
      [counts.cronRuns, "cron run(s)"],
      [counts.sessionAdmissions, "admitted session turn(s)"],
      [counts.sessionMutations, "session lifecycle mutation(s)"],
      [counts.chatRuns, "chat run(s)"],
      [counts.queuedTurns, "queued chat turn(s)"],
      [counts.terminalPersistence, "terminal session write(s)"],
      [counts.terminalSessions, "open terminal session(s)"],
      [counts.lifecycleWrites, "backup or migration write(s)"],
    ] as const;
    return details.filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`);
  };
  const formatDeferredWorkStatus = (status: "active" | "still active") => {
    try {
      const details = formatActiveDetails(getActiveCounts()).join(", ");
      return details ? `${details} ${status}` : "no active work";
    } catch (err) {
      return `pending work unknown (${String(err)})`;
    }
  };
  const waitForActiveWorkBeforeChannelReload = async (
    channels: Iterable<ChannelKind>,
    isTransactionCurrent: () => boolean,
    publicationPending: boolean,
  ): Promise<boolean> => {
    if (!isTransactionCurrent()) {
      return true;
    }
    const initial = getActiveCounts();
    if (initial.totalActive <= 0) {
      return false;
    }
    const channelIds = [...new Set(channels)];
    const channelNames = channelIds.join(", ");
    const shouldProceedForLeaseDemand = (counts: ReturnType<typeof getActiveCounts>) => {
      if (!hasPluginLifecycleLeaseDemand()) {
        return false;
      }
      params.logReload.warn(
        `channel reload proceeding (${channelNames}) with ${formatActiveDetails(counts).join(", ")} still active: caller(s) waiting for the plugin lifecycle lease held by this reload`,
      );
      return true;
    };
    if (shouldProceedForLeaseDemand(initial)) {
      return false;
    }
    const initialDetails = formatActiveDetails(initial);
    params.logReload.warn(
      `config change requires channel reload (${channelNames}) — deferring until ${initialDetails.join(
        ", ",
      )} complete`,
    );
    const timeoutMs = resolveGatewayRestartDeferralTimeoutMs();
    const startedAt = Date.now();
    let nextStillPendingAt = startedAt + CHANNEL_RELOAD_STILL_PENDING_WARN_MS;
    const deferred = {
      channels: channelIds,
      publicationPending,
      isCurrent: isTransactionCurrent,
    };
    deferredChannelReload = deferred;
    try {
      while (true) {
        if (!isTransactionCurrent() || reloadSignal.aborted) {
          return true;
        }
        await sleepWithAbort(CHANNEL_RELOAD_DEFERRAL_POLL_MS, undefined, { ref: false });
        if (!isTransactionCurrent() || reloadSignal.aborted) {
          return true;
        }
        const current = getActiveCounts();
        if (current.totalActive <= 0) {
          return false;
        }
        if (shouldProceedForLeaseDemand(current)) {
          return false;
        }
        const elapsedMs = Date.now() - startedAt;
        if (timeoutMs !== undefined && elapsedMs >= timeoutMs) {
          const remaining = formatActiveDetails(current);
          params.logReload.warn(
            `channel reload timeout after ${elapsedMs}ms with ${remaining.join(
              ", ",
            )} still active; reloading channels anyway`,
          );
          return false;
        }
        if (Date.now() >= nextStillPendingAt) {
          const remaining = formatActiveDetails(current);
          params.logReload.warn(
            `channel reload still deferred after ${elapsedMs}ms with ${remaining.join(", ")} active`,
          );
          nextStillPendingAt = Date.now() + CHANNEL_RELOAD_STILL_PENDING_WARN_MS;
        }
      }
    } finally {
      if (deferredChannelReload === deferred) {
        deferredChannelReload = undefined;
      }
    }
  };

  return {
    formatActiveDetails,
    formatDeferredWorkStatus,
    getActiveCounts,
    getDeferredChannelReloads,
    waitForActiveWorkBeforeChannelReload,
  };
}
