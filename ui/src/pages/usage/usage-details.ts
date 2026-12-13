import { parseAgentSessionKeyParts } from "@openclaw/session-url-contract";
import type { SessionUsageTimeSeries } from "../../../../src/shared/session-usage-timeseries-types.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import {
  beginPanelRefresh,
  completePanelRefresh,
  createPanelRefreshStatus,
  failPanelRefresh,
} from "../../components/panel-refresh-status-state.ts";
import { t } from "../../i18n/index.ts";
import { isGatewayAvailable } from "../../lib/gateway-availability.ts";
import { isMissingOperatorReadScopeError } from "../../lib/gateway-errors.ts";
import type { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import { createPageRequest } from "../../lib/page-request.ts";
import { formatMissingOperatorReadScopeMessage } from "../../lib/permission-error.ts";
import {
  isSessionKeyAddressable,
  sessionNavigationTarget,
  resolveSessionNavigationAgentId,
} from "../../lib/sessions/route-navigation.ts";
import {
  isUiGlobalScopeConfigured,
  resolveUiConfiguredMainKey,
} from "../../lib/sessions/session-key.ts";
import {
  buildSessionUsageDateParams,
  requestSessionUsage,
  type SessionUsageQuery,
  type SessionUsageTarget,
} from "../../lib/sessions/usage.ts";
import type { SessionLogEntry, UsageSessionEntry } from "./usage-state-types.ts";

type UsageDetailTarget = Pick<UsageSessionEntry, "key" | "agentId" | "sessionId">;

function sameUsageTarget(a: UsageDetailTarget | undefined, b: UsageDetailTarget): boolean {
  return a?.key === b.key && a.agentId === b.agentId && a.sessionId === b.sessionId;
}

function createUsageDetailRequest<T>(
  notify: () => void,
  gateway: GatewayPageBinding,
  request: (
    client: GatewayBrowserClient,
    target: SessionUsageTarget,
    signal: AbortSignal,
    sessionId: string | undefined,
  ) => Promise<T>,
  resolveTarget: (key: string) => UsageDetailTarget,
  onClear?: () => void,
) {
  let value: { target: UsageDetailTarget; data?: T } | null = null;
  let status = createPanelRefreshStatus();
  let pending: Promise<void> | null = null;
  const task = createPageRequest(notify, {
    task: async (
      [client, target]: readonly [GatewayBrowserClient, UsageDetailTarget],
      { signal },
    ) => ({
      target,
      // Qualified keys can name disk-backed owners outside the configured roster.
      // Keep key-only wire routing while retaining the full local target identity.
      data: await request(
        client,
        {
          key: target.key,
          ...(!parseAgentSessionKeyParts(target.key.trim()) && target.agentId
            ? { agentId: target.agentId }
            : {}),
        },
        signal,
        target.sessionId,
      ),
    }),
    onComplete: (result) => {
      pending = null;
      value = result;
      status = completePanelRefresh();
    },
    onError: (error) => {
      pending = null;
      const clearData = isMissingOperatorReadScopeError(error);
      status = failPanelRefresh(
        clearData ? createPanelRefreshStatus() : status,
        error,
        gateway.snapshot,
      );
      if (clearData && value) {
        delete value.data;
      }
      if (clearData && status.error) {
        status = { ...status, error: formatMissingOperatorReadScopeMessage("usage details") };
      }
    },
  });

  const cancel = () => {
    if (pending && gateway.snapshot && !isGatewayAvailable(gateway.snapshot)) {
      status = failPanelRefresh(status, undefined, gateway.snapshot);
    }
    pending = null;
    task.reset();
  };
  const reset = (target?: UsageDetailTarget) => {
    value = target ? { target } : null;
    status = createPanelRefreshStatus();
    onClear?.();
  };
  return {
    get data() {
      return value?.data ?? null;
    },
    get status() {
      return status;
    },
    get read() {
      return task.read;
    },
    async recover(sessionKey: string, loadInitial = false): Promise<void> {
      const target = resolveTarget(sessionKey);
      await pending;
      if (
        !pending &&
        (!value || sameUsageTarget(value.target, target)) &&
        gateway.snapshot &&
        isGatewayAvailable(gateway.snapshot) &&
        (status.awaitingGateway || status.error !== null || (loadInitial && !status.hasLoaded))
      ) {
        void this.load(sessionKey);
      }
    },
    load(sessionKey: string, refresh = true, supersede = false): Promise<void> {
      const client = gateway.client;
      if (!client || !gateway.connected) {
        return Promise.resolve();
      }
      const enabled = Boolean(sessionKey);
      const target = resolveTarget(sessionKey);
      const sameTarget = sameUsageTarget(value?.target, target);
      if (!sameTarget || !enabled) {
        reset(enabled ? target : undefined);
      }
      if (!enabled) {
        cancel();
        return Promise.resolve();
      }
      if (sameTarget && (!refresh || (pending && !supersede))) {
        return pending ?? Promise.resolve();
      }
      status = beginPanelRefresh(status);
      return (pending = task.run([client, target]));
    },
    cancel,
    clear() {
      reset();
      cancel();
    },
  };
}

export function createUsageDetails(
  notify: () => void,
  gateway: GatewayPageBinding,
  query: () => SessionUsageQuery,
  sessions: () => UsageSessionEntry[],
  clearTimeSeriesRange: () => void,
) {
  const resolveTarget = (key: string): UsageDetailTarget => {
    const session = sessions().find((entry) => entry.key === key);
    const agentId = session?.agentId ?? query().agentId;
    return { key, ...(agentId ? { agentId } : {}), sessionId: session?.sessionId };
  };
  const timeSeries = createUsageDetailRequest(
    notify,
    gateway,
    async (client, target, signal) => {
      const { startDate, endDate, selectedDays, timeZone } = query();
      const params = selectedDays?.length
        ? { ...target, startDate, endDate, selectedDays, ...buildSessionUsageDateParams(timeZone) }
        : target;
      return (
        (await client.request<SessionUsageTimeSeries | undefined>(
          "sessions.usage.timeseries",
          params,
          { signal },
        )) ?? null
      );
    },
    resolveTarget,
    clearTimeSeriesRange,
  );
  const sessionLogs = createUsageDetailRequest(
    notify,
    gateway,
    async (client, target, signal) => {
      const payload = await client.request<{ logs?: unknown }>(
        "sessions.usage.logs",
        { ...target, limit: 1000 },
        { signal },
      );
      // SAFETY: sessions.usage.logs returns entries normalized by the Gateway's loadSessionLogs.
      return Array.isArray(payload.logs) ? (payload.logs as SessionLogEntry[]) : null;
    },
    resolveTarget,
  );
  const session = createUsageDetailRequest(
    notify,
    gateway,
    async (client, target, signal, sessionId) => {
      const result = await requestSessionUsage(
        client,
        { ...query(), agentId: target.agentId },
        { key: target.key, includeContextWeight: true, signal },
      );
      const selected = result.sessions[0];
      if (
        sessionId !== undefined &&
        selected?.sessionId !== undefined &&
        selected.sessionId !== sessionId
      ) {
        throw new Error(t("usage.details.contextOutOfDate"));
      }
      return selected;
    },
    resolveTarget,
  );
  const requests = [session, timeSeries, sessionLogs];
  return {
    timeSeries,
    sessionLogs,
    session,
    load(sessionKey: string, manualRefresh = false, refreshSummary = false): void {
      void session.load(sessionKey, manualRefresh || refreshSummary, manualRefresh);
      void timeSeries.load(sessionKey, manualRefresh, manualRefresh);
      void sessionLogs.load(sessionKey, manualRefresh, manualRefresh);
    },

    cancel: () => requests.forEach((request) => request.cancel()),
    clear: () => requests.forEach((request) => request.clear()),
  };
}

/** Use the authoritative Usage owner, including raw global keys outside the active agent. */
export function resolveUsageConversationTarget(
  context: ApplicationContext,
  selectedSession: UsageSessionEntry | null,
) {
  const navigationDefaults = {
    agentsList: context.agents.state.agentsList,
    hello: context.gateway.snapshot.hello,
  };
  return selectedSession &&
    isSessionKeyAddressable(selectedSession.key, isUiGlobalScopeConfigured(navigationDefaults))
    ? sessionNavigationTarget({
        face: "chat",
        sessionKey: selectedSession.key,
        basePath: context.basePath,
        fallbackAgentId: resolveSessionNavigationAgentId(context, selectedSession.agentId),
        mainKey: resolveUiConfiguredMainKey(navigationDefaults),
        row: { key: selectedSession.key, displayName: selectedSession.label },
        exactKey: true,
      })
    : null;
}
