import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { resolveSessionStorePathForScope } from "../../config/sessions/session-store-path.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { recentUsageCostWindow } from "../../infra/session-cost-usage-cache-runtime.js";
import {
  loadCostUsageSummary,
  loadCostUsageSummaryFromCache,
  loadSessionCostSummary,
  type CostUsageSummary,
  type SessionCostSummary,
} from "../../infra/session-cost-usage.js";
import { DEFAULT_AGENT_ID, isUnscopedSessionKeySentinel } from "../../routing/session-key.js";
import { sleep } from "../../utils/sleep.js";
import { formatTokenCount } from "../../utils/token-format.js";
import { formatCostUsageCachePrefix, formatUsd } from "../../utils/usage-format.js";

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
export async function loadCurrentSessionCostSummary(params: SessionCostTarget) {
  const agentId = resolveSessionCostAgentId(params);
  return await loadSessionCostSummary({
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

type SessionUsageCostReport =
  | { text: string; readUpdate?: never }
  | {
      text: string;
      readSingle: () => Promise<string>;
      readUpdate: (signal?: AbortSignal) => Promise<string | undefined>;
    };

function hasRefreshableUsage({ cacheStatus }: CostUsageSummary): boolean {
  return cacheStatus?.status === "refreshing" || (cacheStatus?.staleFiles ?? 0) > 0;
}

export async function getSessionUsageCostReport(
  params: SessionCostTarget,
  delivery: "single" | "progressive" = "progressive",
): Promise<SessionUsageCostReport> {
  const agentId = resolveSessionCostAgentId(params);
  const session = await loadCurrentSessionCostSummary(params);
  const query = { config: params.cfg, agentId, ...recentUsageCostWindow() };
  const today = new Date(query.endMs).toLocaleDateString("en-CA");
  const readSingle = async () =>
    formatSessionUsageCostSummary(session, await loadCostUsageSummary(query), today);
  if (delivery === "single") {
    return { text: await readSingle() };
  }
  const initial = await loadCostUsageSummaryFromCache({ ...query, requestRefresh: "background" });
  const text = formatSessionUsageCostSummary(session, initial, today);
  if (!hasRefreshableUsage(initial)) {
    return { text };
  }
  return {
    text,
    readSingle,
    async readUpdate(signal?: AbortSignal): Promise<string | undefined> {
      for (const delayMs of [5_000, 10_000]) {
        try {
          await sleep(delayMs, signal);
          const updated = await loadCostUsageSummaryFromCache(query);
          if (signal?.aborted) {
            return undefined;
          }
          if (updated.cacheStatus?.status === "fresh") {
            const latestSession =
              session?.staleSince !== undefined || (!session && params.sessionEntry?.sessionId)
                ? await loadCurrentSessionCostSummary(params)
                : session;
            return signal?.aborted
              ? undefined
              : formatSessionUsageCostSummary(latestSession, updated, today);
          }
          if (!hasRefreshableUsage(updated)) {
            return undefined;
          }
        } catch {
          if (signal?.aborted) {
            return undefined;
          }
        }
      }
      return undefined;
    },
  };
}

function formatSessionUsageCostSummary(
  sessionSummary: SessionCostSummary | null,
  summary: CostUsageSummary,
  todayKey: string,
): string {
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

  const todayEntry = summary.daily.find((entry) => entry.date === todayKey);
  const todayCost = formatUsd(todayEntry?.totalCost);
  const todaySuffix = (todayEntry?.missingCostEntries ?? 0) > 0 ? " (partial)" : "";
  const todayLine = `Today ${todayCost ?? "n/a"}${todaySuffix}`;

  const last30Cost = formatUsd(summary.totals.totalCost);
  const last30Suffix = summary.totals.missingCostEntries > 0 ? " (partial)" : "";
  const last30Line = `Last 30d ${last30Cost ?? "n/a"}${last30Suffix}`;

  const cachePrefix = formatCostUsageCachePrefix(summary.cacheStatus);
  return `💸 Usage cost\n${sessionLine}\n${cachePrefix}${todayLine}\n${last30Line}`;
}
