/**
 * Production wiring for `createBackgroundActivityIndicator`'s two "armed
 * background work" sources, plus the channel-resolution target adapter.
 *
 * Each source maps directly onto a real, currently-tracked gateway state --
 * never a self-report -- so a session only lights up when there is a
 * genuine mechanism that will bring it back:
 *
 * - Subagent wait: `subagentRuns` (src/agents/subagents/registry/
 *   subagent-registry-memory.ts), filtered by `isSubagentRunLive` (src/
 *   agents/subagents/registry/subagent-run-liveness.ts), which requires
 *   both an open execution (`endedAt` unset) *and* a live, currently
 *   registered `agent-run-registry` context/owner/lease for that exact
 *   run's `lifecycleGeneration` -- so an orphaned or merely-claimed wait
 *   (the "hollow wait" failure mode) does not count. The run must also owe
 *   its requester a completion (`expectsCompletionMessage`), and must not
 *   already be covered by requester wait typing (`startRequesterWaitTyping`).
 * - Cron/automation wake: `GatewayCronServiceContract.list()` (src/cron/
 *   service-contract.ts), filtered to jobs that are running now or whose
 *   `state.nextRunAtMs` is imminent, resolved to session keys via
 *   `resolveCronJobSessionBindings` (src/cron/job-session-bindings.ts).
 */
import { isDeepStrictEqual } from "node:util";
import { resolveAgentConfig } from "../agents/agent-scope-config.js";
import { isSubagentCompletionCancelled } from "../agents/subagents/registry/subagent-control-kill-intent.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { canAnchorRequesterWaitTyping } from "../agents/subagents/registry/subagent-registry-typing-owner.js";
import { isSubagentRunLive } from "../agents/subagents/registry/subagent-run-liveness.js";
import { getLoadedChannelPluginById } from "../channels/plugins/registry-loaded.js";
import { extractDeliveryInfo } from "../config/sessions/delivery-info.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { captureSessionEntrySourceAssertion } from "../config/sessions/session-entry-source-authority.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCronJobSessionBindings } from "../cron/job-session-bindings.js";
import type { CronJob } from "../cron/types.js";
import type { GatewayCronServiceContract } from "../gateway/server-cron-contract.js";
import { resolveSessionStoreIdentity } from "../gateway/session-store-key.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import type { BackgroundActivityRoute } from "./background-activity-indicator.js";

/** As with requester-wait typing, bind the exact session and delivery before
 * starting a loop. Re-check synchronously after any waits inside the adapter. */
export async function prepareBackgroundActivityRoute(
  sessionKey: string,
  route: BackgroundActivityRoute,
  getConfig: () => OpenClawConfig,
) {
  const cfg = getConfig();
  const { agentId, canonicalKey } = resolveSessionStoreIdentity({ cfg, sessionKey });
  const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
  const scope = { agentId, sessionKey: canonicalKey, storePath };
  const refuse = (): never => {
    throw new Error("Background typing route retired");
  };
  const assertHostCurrent = () => {
    const current = getConfig();
    const identity = resolveSessionStoreIdentity({ cfg: current, sessionKey });
    if (
      identity.agentId !== agentId ||
      identity.canonicalKey !== canonicalKey ||
      resolveSessionStorePathCore(current.session?.store, { agentId }) !== storePath ||
      getLoadedChannelPluginById(route.channel) !== route.plugin ||
      !isDeepStrictEqual(current.channels?.[route.channel], cfg.channels?.[route.channel])
    ) {
      refuse();
    }
  };
  const entry = await readSessionEntryReadOnlyInWorker(scope, assertHostCurrent);
  const delivery = deliveryContextFromSession(entry);
  if (
    !entry ||
    !delivery ||
    delivery.channel !== route.channel ||
    delivery.to !== route.to ||
    delivery.accountId !== route.accountId ||
    delivery.threadId !== route.threadId
  ) {
    return refuse();
  }
  return captureSessionEntrySourceAssertion({
    scope,
    expected: entry,
    fields: ["sessionId", "lifecycleRevision", "delivery"],
    assertCurrent: assertHostCurrent,
    assertHostCurrent,
    refuse,
  }).prepareSessionSource();
}

/** A job whose next fire slipped into the very recent past still counts as
 * "armed": the scheduler tick that advances `nextRunAtMs` past the fire it
 * just triggered can lag the fire itself by a few seconds. */
const CRON_WAKE_PAST_DUE_GRACE_MS = 30_000;

/** How far ahead a scheduled fire counts as "about to happen". A daily or
 * weekly job is idle between fires, not working; only the last stretch
 * before a fire (a few indicator polls) is worth signalling. */
const CRON_WAKE_IMMINENT_WINDOW_MS = 60_000;

/** Session (requester) keys with a live subagent run their parent is genuinely awaiting. */
export function listArmedSubagentWaitSessionKeys(): string[] {
  const keys = new Set<string>();
  const owned = new Set<string>();
  for (const entry of subagentRuns.values()) {
    const requesterSessionKey = entry.requesterSessionKey?.trim();
    if (
      !requesterSessionKey ||
      entry.collect === true ||
      entry.expectsCompletionMessage !== true ||
      isSubagentCompletionCancelled(entry) ||
      !isSubagentRunLive(entry)
    ) {
      continue;
    }
    if (
      canAnchorRequesterWaitTyping(entry) &&
      entry.requesterOrigin?.channel &&
      getLoadedChannelPluginById(entry.requesterOrigin.channel)?.heartbeat?.sendTypingGuarded
    ) {
      owned.add(requesterSessionKey);
    } else {
      keys.add(requesterSessionKey);
    }
  }
  for (const key of owned) {
    keys.delete(key);
  }
  return [...keys];
}

function hasArmedCronWake(job: Pick<CronJob, "state">, now: number): boolean {
  if (typeof job.state.runningAtMs === "number") {
    return true;
  }
  const nextRunAtMs = job.state.nextRunAtMs;
  return (
    typeof nextRunAtMs === "number" &&
    nextRunAtMs >= now - CRON_WAKE_PAST_DUE_GRACE_MS &&
    nextRunAtMs <= now + CRON_WAKE_IMMINENT_WINDOW_MS
  );
}

/** Session keys bound to an enabled automation/cron job that is running or about to fire. */
export async function listArmedCronWakeSessionKeys(params: {
  cron: Pick<GatewayCronServiceContract, "list" | "getDefaultAgentId">;
  cfg: OpenClawConfig;
  now?: number;
}): Promise<string[]> {
  // `list()` with no opts already restricts to enabled jobs (see isJobEnabled
  // in src/cron/service/jobs-scheduling.ts via src/cron/service/ops-read.ts).
  const jobs = await params.cron.list();
  const defaultAgentId = params.cron.getDefaultAgentId();
  const now = params.now ?? Date.now();
  const keys = new Set<string>();
  for (const job of jobs) {
    if (!hasArmedCronWake(job, now)) {
      continue;
    }
    for (const sessionKey of resolveCronJobSessionBindings(job, {
      cfg: params.cfg,
      defaultAgentId,
    }).keys()) {
      keys.add(sessionKey);
    }
  }
  return [...keys];
}

/** Resolves a session's current routable channel delivery target, if any. */
export async function resolveBackgroundActivitySessionDelivery(
  sessionKey: string,
  cfg: OpenClawConfig,
) {
  return (await extractDeliveryInfo(sessionKey, { cfg })).deliveryContext;
}

/** Honors the same per-agent/global `typingMode: "never"` opt-out the turn-bound
 * and lifecycle typing paths already respect. */
export function isBackgroundActivityTypingEnabled(
  sessionKey: string,
  cfg: OpenClawConfig,
): boolean {
  const { agentId } = resolveSessionStoreIdentity({ cfg, sessionKey });
  const typingMode =
    resolveAgentConfig(cfg, agentId)?.typingMode ?? cfg.agents?.defaults?.typingMode;
  return typingMode !== "never";
}

/** The configured typing keepalive cadence, when one is set. */
export function resolveBackgroundActivityTypingIntervalSeconds(
  cfg: OpenClawConfig,
): number | undefined {
  const configured = cfg.agents?.defaults?.typingIntervalSeconds;
  return typeof configured === "number" && configured > 0 ? configured : undefined;
}
