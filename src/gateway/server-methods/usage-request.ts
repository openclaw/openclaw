import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { UsageCostRefreshRequest } from "../../infra/session-cost-usage-refresh.types.js";
import type { CostUsageSummary } from "../../infra/session-cost-usage.types.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { operatorSessionCap } from "../operator-role-policy.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { isGatewayAdmin } from "../session-sharing.js";
import { respondError } from "./response.js";
import type { RespondFn } from "./types.js";
import {
  resolveDateInterpretation,
  resolveDateRange,
  resolveDayBucket,
  type DateInterpretation,
  type DateRange,
} from "./usage-date-range.js";
import {
  isCostUsageSummaryComplete,
  loadCostUsageSummaryCached,
  readRetainedCostUsageSummary,
} from "./usage-result-cache.js";
import { withUsageRequestBudget } from "./usage-session-loading.js";
import { resolveSessionUsageTarget } from "./usage-session-selection.js";

export async function resolveSessionUsageFileOrRespond(
  params: { key?: unknown; agentId?: unknown } | undefined,
  detail: "timeseries" | "logs",
  respond: RespondFn,
  config: OpenClawConfig,
) {
  const key = normalizeOptionalString(params?.key);
  if (!key) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, `key is required for ${detail}`);
    return null;
  }
  const sessionOwner = resolveRequestedSessionAgentId(
    config,
    key,
    normalizeOptionalString(params?.agentId),
  );
  if (!sessionOwner.ok) {
    respond(false, undefined, sessionOwner.error);
    return null;
  }
  let resolved: Awaited<ReturnType<typeof resolveSessionUsageTarget>>;
  try {
    resolved = await resolveSessionUsageTarget(key, config, sessionOwner.agentId);
  } catch {
    getAsyncWorkSignal()?.throwIfAborted();
    resolved = undefined;
  }
  if (!resolved) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, `Invalid session key: ${key}`);
    return null;
  }
  return { config, key, ...resolved };
}

export function resolveUsageDateRangeOrRespond(
  params: Parameters<typeof resolveDateRange>[0],
  respond: RespondFn,
): { interpretation: DateInterpretation; range: DateRange } | null {
  const interpretation = resolveDateInterpretation(params);
  if (!interpretation.ok) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, interpretation.error);
    return null;
  }

  const range = resolveDateRange(params, interpretation.value);
  if (!range.ok) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, range.error);
    return null;
  }
  return { interpretation: interpretation.value, range: range.value };
}

const COST_BUDGET_HINT =
  "Usage cost request exceeded its 15-second budget; retry later or request a shorter date range.";
const PARTIAL_COST_HINT =
  "Usage cost request exceeded its 15-second budget; these totals may be incomplete. Retry later.";

export const usageCostHandler = withUsageRequestBudget(
  async ({ respond, params, context, client }, budget) => {
    const dateRange = resolveUsageDateRangeOrRespond(params ?? {}, respond);
    if (!dateRange) {
      return;
    }
    const { interpretation: dateInterpretation, range } = dateRange;
    const config = context.getRuntimeConfig();
    if (
      !isGatewayAdmin(client ?? null) &&
      ["none", "invited"].includes(operatorSessionCap(client ?? null, config) ?? "")
    ) {
      respondError(
        respond,
        ErrorCodes.FORBIDDEN,
        "Aggregate usage includes sessions hidden by your operator role; ask an administrator to review Gateway-wide usage.",
      );
      return;
    }
    const { startMs, endMs } = range;
    const requestedAgentId = params?.agentId;
    const requestedAgentScope = params?.agentScope;
    if (requestedAgentId !== undefined && typeof requestedAgentId !== "string") {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "agentId must be a string");
      return;
    }
    if (requestedAgentScope !== undefined && requestedAgentScope !== "all") {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "agentScope must be 'all' when provided");
      return;
    }
    const agentId = normalizeOptionalString(requestedAgentId);
    if (requestedAgentScope === "all" && agentId) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "agentScope=all cannot be combined with agentId",
      );
      return;
    }
    const agentScope = requestedAgentScope === "all" ? "all" : undefined;
    let effectiveAgentId = agentId;
    if (!agentScope && !effectiveAgentId) {
      const requestedAgent = resolveRequestedSessionAgentId(config, "main");
      if (!requestedAgent.ok) {
        respond(false, undefined, requestedAgent.error);
        return;
      }
      effectiveAgentId = requestedAgent.agentId;
    }
    const pending: UsageCostRefreshRequest[] = [];
    const summaryParams: Parameters<typeof loadCostUsageSummaryCached>[0] = {
      startMs,
      endMs,
      dayBucket: resolveDayBucket(dateInterpretation, range.civilDays),
      config,
      agentId: effectiveAgentId,
      agentScope,
      onPendingRefresh: context.requestUsageBackfill ? (target) => pending.push(target) : undefined,
    };
    let readInterim: (() => CostUsageSummary | undefined) | undefined;
    const summary: CostUsageSummary | undefined = await budget.read(
      () =>
        loadCostUsageSummaryCached(summaryParams, (read) => {
          readInterim = read;
        }),
      () => {
        const available = readRetainedCostUsageSummary(summaryParams) ?? readInterim?.();
        return available && !isCostUsageSummaryComplete(available)
          ? { ...available, partial: { reason: "time-budget", message: PARTIAL_COST_HINT } }
          : available;
      },
    );
    if (!summary || summary.partial) {
      respondError(
        respond,
        ErrorCodes.UNAVAILABLE,
        COST_BUDGET_HINT,
        summary && { details: { partialSummary: summary } },
      );
      return;
    }
    if (!pending.length) {
      respond(true, summary, undefined);
      return;
    }
    respond(true, summary, undefined, undefined, () => (error) => {
      if (!error) {
        for (const target of pending) {
          context.requestUsageBackfill?.(target);
        }
      }
    });
  },
  { cancelOnReply: true },
);
