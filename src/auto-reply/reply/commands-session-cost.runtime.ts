import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { resolveSessionStorePathForScope } from "../../config/sessions/session-store-path.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  createUsageCostPublicationDeadline,
  defaultCostUsageWindow,
} from "../../infra/session-cost-usage-cache-runtime.js";
import {
  loadCostUsageSummaryFromCache,
  loadSessionCostSummary,
} from "../../infra/session-cost-usage.js";
import { DEFAULT_AGENT_ID, isUnscopedSessionKeySentinel } from "../../routing/session-key.js";
import { formatTokenCount } from "../../utils/token-format.js";
import { formatCostUsageCachePrefix, formatUsd } from "../../utils/usage-format.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import { releaseReplyInputLane } from "./reply-source-binding.js";

type SessionCostTarget = {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
  sessionEntry?: SessionEntry;
  storePath?: string;
};

function resolveSessionCostAgentId(params: SessionCostTarget): string {
  const sessionAgentId =
    params.sessionKey && !isUnscopedSessionKeySentinel(params.sessionKey)
      ? resolveSessionAgentId({
          sessionKey: params.sessionKey,
          config: params.cfg,
          agentId: params.agentId,
        })
      : params.agentId;
  return sessionAgentId ?? DEFAULT_AGENT_ID;
}

/** Lifetime usage of the current session instance, shared by `/usage cost` and `/context`. */
export async function loadCurrentSessionCostSummary(
  params: SessionCostTarget,
  reportWindow?: {
    publicationDeadline: number;
    endMs: number;
    onSourceCaptured?: () => void;
    reportSignal?: AbortSignal;
  },
) {
  const agentId = resolveSessionCostAgentId(params);
  return await loadSessionCostSummary({
    ...reportWindow,
    includeUntimestamped: true,
    sessionId: params.sessionEntry?.sessionId,
    ...(params.sessionEntry?.sessionId && params.sessionKey
      ? {
          sessionTarget: {
            agentId,
            sessionId: params.sessionEntry.sessionId,
            sessionKey: params.sessionKey,
            storePath: resolveSessionStorePathForScope({
              agentId,
              sessionKey: params.sessionKey,
              storePath:
                params.storePath ??
                resolveSessionStorePathCore(params.cfg.session?.store, { agentId }),
            }),
          },
        }
      : {}),
    config: params.cfg,
    agentId,
  });
}

export async function formatSessionUsageCostSummary(
  params: SessionCostTarget,
  options?: InternalGetReplyOptions,
): Promise<string> {
  const agentId = resolveSessionCostAgentId(params);
  const controller = new AbortController();
  const reportSignal = options?.abortSignal
    ? AbortSignal.any([options.abortSignal, controller.signal])
    : controller.signal;
  reportSignal.throwIfAborted();
  const report = { publicationDeadline: createUsageCostPublicationDeadline(), reportSignal };
  const window = defaultCostUsageWindow(Date.now());
  const { endMs } = window;
  const reads = [
    loadCurrentSessionCostSummary(params, {
      ...report,
      endMs,
      onSourceCaptured: () => {
        reportSignal.throwIfAborted();
        releaseReplyInputLane(options);
      },
    }),
    loadCostUsageSummaryFromCache({ config: params.cfg, agentId, ...window, ...report }),
  ] as const;
  const [sessionSummary, summary] = await Promise.all(reads).catch(async (error: unknown) => {
    controller.abort(error);
    await Promise.allSettled(reads);
    throw error;
  });
  reportSignal.throwIfAborted();

  const sessionCost = formatUsd(sessionSummary?.totalCost);
  const sessionTokens = sessionSummary?.totalTokens
    ? formatTokenCount(sessionSummary.totalTokens)
    : undefined;
  const sessionSuffix =
    sessionSummary?.staleSince !== undefined
      ? " (stale)"
      : (sessionSummary?.missingCostEntries ?? 0) > 0
        ? " (partial)"
        : "";
  const sessionLine =
    sessionCost || sessionTokens
      ? `Session ${sessionCost ?? "n/a"}${sessionSuffix}${sessionTokens ? ` · ${sessionTokens} tokens` : ""}`
      : "Session n/a";

  const todayKey = new Date(endMs).toLocaleDateString("en-CA");
  const todayEntry = summary.daily.find((entry) => entry.date === todayKey);
  const todayCost = formatUsd(todayEntry?.totalCost);
  const todaySuffix = (todayEntry?.missingCostEntries ?? 0) > 0 ? " (partial)" : "";
  const todayLine = `Today ${todayCost ?? "n/a"}${todaySuffix}`;

  const last30Cost = formatUsd(summary.totals.totalCost);
  const last30Suffix = summary.totals.missingCostEntries > 0 ? " (partial)" : "";
  const last30Line = `Last 30d ${last30Cost ?? "n/a"}${last30Suffix}`;

  // Only the date-range rows use aggregate freshness; the session total is loaded separately.
  const cachePrefix = formatCostUsageCachePrefix(summary.cacheStatus);
  return `💸 Usage cost\n${sessionLine}\n${cachePrefix}${todayLine}\n${last30Line}`;
}
