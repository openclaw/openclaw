import { expectDefined } from "@openclaw/normalization-core";
import { asNullableObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { listAgentEntries } from "../../agents/agent-roster.js";
import { redactChannelStatusSummaryBaseUrl } from "../../channels/account-snapshot-fields.js";
import {
  buildChannelAccountSnapshotFromInspection,
  buildChannelAccountSnapshotFromRuntime,
} from "../../channels/account-summary.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { listReadOnlyChannelPluginsForConfig } from "../../channels/plugins/read-only.js";
import { buildChannelAccountSnapshotFromAccount } from "../../channels/plugins/status.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { ChannelAccountSnapshot } from "../../channels/plugins/types.public.js";
import { resolveUnavailableChannelAccountSnapshot } from "../../channels/status/account-state.js";
import { tryResolveLegacyCompatibilityAgentId } from "../../config/legacy.default-agent-owner.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import type { SessionEntrySummary } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isDiagnosticFlagEnabled } from "../../infra/diagnostic-flags.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  projectHeartbeatSummary,
  readHeartbeatSummaryForStatus,
  readHeartbeatSummarySnapshot,
} from "../../infra/heartbeat-summary-snapshot.js";
import { redactToolPayloadTextWithConfig } from "../../logging/redact.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { PluginInstanceUnavailableError } from "../../plugins/plugin-instance-error.js";
import {
  degradedPluginMatchesRoot,
  listActiveDegradedPlugins,
  toPublicPluginVerificationDiagnostic,
} from "../../plugins/runtime-degraded-state.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import { listPluginServiceHealthFailures } from "../../plugins/service-health.js";
import { buildChannelAccountBindings } from "../../routing/bindings.js";
import { DEFAULT_ACCOUNT_ID, normalizeAgentId } from "../../routing/session-key.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { settleCurrentReadPreparations } from "../../shared/current-read-authority.js";
import { createPermitPool } from "../../shared/permit-pool.js";
import {
  ABSOLUTE_DEADLINE_EXPIRED,
  awaitWithinDeadline,
  scheduleAbsoluteDeadline,
} from "../../utils/absolute-deadline.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import {
  DEFAULT_CHANNEL_CONNECT_GRACE_MS,
  DEFAULT_CHANNEL_STALE_EVENT_THRESHOLD_MS,
  resolveChannelHealthState,
} from "../channel-health-policy.js";
import type { GatewayHotReloadStatus } from "../config-reload-status.types.js";
import type { ChannelRuntimeSnapshot } from "../server-channel-runtime.types.js";
import type { GatewayCronState } from "../server-cron-contract.js";
import type { SessionRowProjection } from "../session-row-projection.js";
import { buildNonSensitiveProbeFailure, resolveHealthAccountContext } from "./account-context.js";
import { buildContextEngineHealthSummary } from "./context-engine.js";
import {
  buildDeliveryQueueHealthSummary,
  captureDeliveryQueueHealthContext,
} from "./delivery-queue.js";
import type {
  AgentHealthSummary,
  ChannelAccountHealthSummary,
  ChannelHealthSummary,
  HealthSummary,
  PluginHealthErrorSummary,
  PluginHealthSummary,
} from "./types.js";

const HEALTH_COLLECTION_TIMEOUT_MS = 7_000;
const monotonicNow = () => performance.now();
const HEALTH_PROBE_CONCURRENCY = 5;
const HEALTH_RECENT_SESSION_LIMIT = 5;
const healthLog = createSubsystemLogger("health");

type HealthSnapshotAudience = "public" | "admin";

const debugHealth = (
  cfg: OpenClawConfig | undefined,
  message: string,
  meta?: Record<string, unknown>,
) => {
  if (isDiagnosticFlagEnabled("health", cfg)) {
    healthLog.info(message, meta);
  }
};

export function resolveHealthAgentOrder(cfg: OpenClawConfig) {
  const defaultAgentId = tryResolveLegacyCompatibilityAgentId(cfg);
  const entries = listAgentEntries(cfg);
  const seen = new Set<string>();
  const ordered: Array<{ id: string; name?: string }> = [];

  for (const entry of entries) {
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      continue;
    }
    const id = normalizeAgentId(entry.id);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    ordered.push({ id, name: typeof entry.name === "string" ? entry.name : undefined });
  }

  if (defaultAgentId && !seen.has(defaultAgentId)) {
    ordered.unshift({ id: defaultAgentId });
  }

  return { defaultAgentId, ordered };
}

function projectHealthSessions(
  path: string,
  summary: { count: number; recent: SessionEntrySummary[] },
) {
  const recent = summary.recent.map(({ sessionKey: key, entry }) => ({
    key,
    updatedAt: entry.updatedAt || null,
    age: entry.updatedAt ? Date.now() - entry.updatedAt : null,
  }));
  return {
    path,
    count: summary.count,
    recent,
  } satisfies HealthSummary["sessions"];
}

export async function buildHealthAgentSummaries(
  cfg: OpenClawConfig,
  order: ReturnType<typeof resolveHealthAgentOrder>,
  projection?: SessionRowProjection,
): Promise<AgentHealthSummary[]> {
  return (await prepareHealthAgentSummaries(cfg, order, projection)).publish().agents;
}

async function prepareHealthAgentSummaries(
  cfg: OpenClawConfig,
  { defaultAgentId, ordered }: ReturnType<typeof resolveHealthAgentOrder>,
  projection?: SessionRowProjection,
  cronState?: Pick<GatewayCronState, "storePath" | "readHeartbeatSummary">,
) {
  const [{ prepareStatusSessionStores }, { isTransientSqliteError }] = await Promise.all([
    import("../../status/session-stores.js"),
    import("../../infra/unhandled-rejections.js"),
  ]);
  const [heartbeat, sessionStores] = await settleCurrentReadPreparations([
    readHeartbeatSummaryForStatus(
      () =>
        cronState?.readHeartbeatSummary?.(cfg) ??
        readHeartbeatSummarySnapshot(cfg, cronState?.storePath),
    ),
    prepareStatusSessionStores(cfg, ordered, HEALTH_RECENT_SESSION_LIMIT, {
      projection,
      fallbackToUnscopedStore: true,
      recoverReadError(error) {
        if (!isTransientSqliteError(error)) {
          throw error;
        }
        return { count: 0, recent: [], byAgent: new Map() };
      },
    }),
  ] as const);
  const heartbeatJobs = new Map(heartbeat.jobs.toReversed().map((job) => [job.agentId, job]));
  return {
    publish() {
      const stores = sessionStores.publish();
      const displayDefaultId =
        defaultAgentId && !stores.byAgent.some(({ agent }) => agent.id === defaultAgentId)
          ? stores.byAgent[0]?.agent.id
          : defaultAgentId;
      const agents: AgentHealthSummary[] = stores.byAgent.map(({ agent, ...store }) => ({
        agentId: agent.id,
        name: agent.name,
        isDefault: agent.id === displayDefaultId,
        heartbeat: projectHeartbeatSummary(heartbeatJobs.get(agent.id), heartbeat.selectionWarning),
        sessions: projectHealthSessions(store.path, store),
      }));
      return {
        agents,
        sessions:
          (agents.find((agent) => agent.isDefault) ?? agents[0])?.sessions ??
          projectHealthSessions(
            stores.paths[0] ??
              resolveSessionStorePathCore(cfg.session?.store, {
                agentId: defaultAgentId ?? ordered[0]?.id,
              }),
            stores,
          ),
      };
    },
  };
}

function buildPluginHealthSummary(cfg: OpenClawConfig): PluginHealthSummary | undefined {
  function projectError(
    plugin: NonNullable<ReturnType<typeof getActivePluginRegistry>>["plugins"][number] | undefined,
    error: PluginHealthErrorSummary,
  ): PluginHealthErrorSummary {
    return {
      ...error,
      activationSource: plugin?.activationSource,
      activationReason: plugin?.activationReason,
      error: truncateUtf16Safe(redactToolPayloadTextWithConfig(error.error, cfg.logging), 1_000),
    };
  }
  const registry = getActivePluginRegistry();
  const degradedPlugins = listActiveDegradedPlugins();
  const unavailable = degradedPlugins
    .map(({ pluginId, state, diagnostic }) => ({
      id: pluginId,
      state,
      diagnostic: toPublicPluginVerificationDiagnostic(diagnostic),
    }))
    // oxlint-disable-next-line unicorn/no-array-sort -- The mapped health summaries are private to this collection.
    .sort((left, right) => left.id.localeCompare(right.id));
  const loaded = (registry?.plugins ?? [])
    .filter((plugin) => plugin.status === "loaded")
    .map((plugin) => plugin.id)
    // oxlint-disable-next-line unicorn/no-array-sort -- The mapped plugin IDs are private to this collection.
    .sort((left, right) => left.localeCompare(right));
  const loadErrors = (registry?.plugins ?? [])
    .filter(
      (plugin) =>
        plugin.status === "error" &&
        !degradedPlugins.some(
          (degraded) =>
            plugin.id === degraded.pluginId &&
            plugin.failurePhase === "validation" &&
            plugin.activationReason === `configured-unavailable: ${degraded.diagnostic.reason}` &&
            Boolean(plugin.rootDir) &&
            degradedPluginMatchesRoot(degraded, plugin.rootDir ?? ""),
        ),
    )
    .map((plugin) =>
      projectError(plugin, {
        id: plugin.id,
        origin: plugin.origin,
        activated: plugin.activated === true,
        error: plugin.error ?? "unknown plugin load error",
        ...(plugin.failurePhase ? { failurePhase: plugin.failurePhase } : {}),
      }),
    );
  const serviceErrors = registry
    ? listPluginServiceHealthFailures(registry).map((failure) =>
        projectError(
          registry.plugins.find((entry) => entry.id === failure.pluginId),
          {
            id: failure.pluginId,
            origin: failure.origin,
            activated: true,
            failurePhase: "service",
            error: `service ${failure.serviceId}: ${failure.error}`,
          },
        ),
      )
    : [];
  // oxlint-disable-next-line unicorn/no-array-sort -- The combined error array is private to this collection.
  const errors = [...loadErrors, ...serviceErrors].sort(
    (left, right) => left.id.localeCompare(right.id) || left.error.localeCompare(right.error),
  );
  if (loaded.length === 0 && errors.length === 0 && unavailable.length === 0) {
    return undefined;
  }
  return { loaded, errors, unavailable };
}

type HealthChannelPlan = {
  plugin: ChannelPlugin;
  defaultAccountId: string;
  preferredAccountId: string;
  accountIds: string[];
  configuredAccountIds: ReadonlySet<string>;
  accountSummaries: Record<string, ChannelAccountHealthSummary>;
};

const healthOperationPermits = createPermitPool(HEALTH_PROBE_CONCURRENCY);

function buildHealthTimeoutRecord(accountId: string): ChannelAccountHealthSummary {
  const error = `health collection timed out after ${HEALTH_COLLECTION_TIMEOUT_MS}ms`;
  return {
    accountId,
    lastError: error,
    probe: { timedOut: true, error },
  };
}

function resolveHealthProbeTimeoutMs(deadlineAtMs: number): number {
  return Math.max(1, Math.floor(deadlineAtMs - performance.now()));
}

function buildRecordedHealthAccount(
  channelId: string,
  runtimeAccount: ChannelAccountSnapshot,
): ChannelAccountHealthSummary {
  const snapshot = buildChannelAccountSnapshotFromRuntime(runtimeAccount);
  const healthState = resolveChannelHealthState(snapshot, {
    channelId,
    now: Date.now(),
    staleEventThresholdMs: DEFAULT_CHANNEL_STALE_EVENT_THRESHOLD_MS,
    channelConnectGraceMs: DEFAULT_CHANNEL_CONNECT_GRACE_MS,
  });
  return { ...snapshot, ...(healthState !== undefined ? { healthState } : {}) };
}

function buildRetiredHealthAccount(
  channelId: string,
  account: ChannelAccountSnapshot,
): ChannelAccountHealthSummary {
  return buildRecordedHealthAccount(
    channelId,
    account.running === false
      ? account
      : {
          ...account,
          running: false,
          lifecycle: account.lifecycle === "blocked" ? "blocked" : "stopped",
          ...(typeof account.connected === "boolean" ? { connected: false } : {}),
        },
  );
}

async function buildHealthAccountRecord(params: {
  plugin: ChannelPlugin;
  cfg: OpenClawConfig;
  accountId: string;
  defaultAccountId: string;
  includeSensitive: boolean;
  probe: boolean;
  deadlineAtMs: number;
  deadlineFallback: { record: ChannelAccountHealthSummary };
  runtimeSnapshot?: ChannelRuntimeSnapshot;
  runtimeOnly: boolean;
}): Promise<ChannelAccountHealthSummary> {
  const timedOut = () => params.deadlineFallback.record;
  const runtimeAccount =
    params.runtimeSnapshot?.channelAccounts[params.plugin.id]?.[params.accountId];
  const runtimeSnapshot =
    runtimeAccount ??
    (params.accountId === params.defaultAccountId
      ? params.runtimeSnapshot?.channels[params.plugin.id]
      : undefined);
  const recordedAccount =
    runtimeAccount ??
    (params.runtimeSnapshot?.reloadingChannels?.has(params.plugin.id)
      ? { accountId: params.accountId, running: false }
      : undefined);
  const recorded =
    params.runtimeOnly && recordedAccount
      ? buildRecordedHealthAccount(params.plugin.id, recordedAccount)
      : undefined;
  const unavailable = resolveUnavailableChannelAccountSnapshot(params.cfg, {
    channelId: params.plugin.id,
    accountId: params.accountId,
    runtime: recorded ?? runtimeSnapshot,
  });
  if (unavailable) {
    return unavailable;
  }
  if (recorded) {
    return recorded;
  }
  const { probeAccount, inspectedAccount, enabled, configured, diagnostics } =
    await resolveHealthAccountContext({
      plugin: params.plugin,
      cfg: params.cfg,
      accountId: params.accountId,
    });
  if (performance.now() >= params.deadlineAtMs) {
    return timedOut();
  }
  if (diagnostics.length > 0) {
    debugHealth(params.cfg, "account.diagnostics", {
      channel: params.plugin.id,
      accountId: params.accountId,
      diagnostics,
    });
  }

  let probe: unknown;
  let lastProbeAt: number | null = null;
  if (
    probeAccount !== undefined &&
    enabled &&
    configured === true &&
    params.probe &&
    params.plugin.status?.probeAccount
  ) {
    try {
      probe = await params.plugin.status.probeAccount({
        account: probeAccount,
        timeoutMs: resolveHealthProbeTimeoutMs(params.deadlineAtMs),
        cfg: params.cfg,
      });
    } catch (error) {
      if (error instanceof PluginInstanceUnavailableError) {
        throw error;
      }
      probe = { ok: false, error: formatErrorMessage(error) };
    }
    lastProbeAt = Date.now();
  }
  const nonSensitiveProbeFailure = buildNonSensitiveProbeFailure(params.plugin.id, probe);
  const snapshotProbe = params.includeSensitive ? probe : nonSensitiveProbeFailure;
  const failure = asNullableObjectRecord(snapshotProbe);
  if (failure?.ok === false && failure.timedOut !== true) {
    params.deadlineFallback.record = {
      accountId: params.accountId,
      probe: snapshotProbe,
      ...(typeof failure.error === "string" ? { lastError: failure.error } : {}),
    };
  }
  if (performance.now() >= params.deadlineAtMs) {
    return timedOut();
  }

  const bot = asNullableObjectRecord(asNullableObjectRecord(probe)?.bot);
  if (bot?.username) {
    debugHealth(params.cfg, "probe.bot", {
      channel: params.plugin.id,
      accountId: params.accountId,
      username: bot.username,
    });
  }

  const snapshot: ChannelAccountSnapshot =
    probeAccount === undefined
      ? buildChannelAccountSnapshotFromInspection({
          account: inspectedAccount,
          accountId: params.accountId,
          runtime: runtimeSnapshot,
          probe: snapshotProbe,
        })
      : await buildChannelAccountSnapshotFromAccount({
          plugin: params.plugin,
          cfg: params.cfg,
          accountId: params.accountId,
          account: probeAccount,
          runtime: runtimeSnapshot,
          probe: snapshotProbe,
          enabledFallback: enabled,
          configuredFallback: configured,
        });
  if (performance.now() >= params.deadlineAtMs) {
    return timedOut();
  }
  if (lastProbeAt) {
    snapshot.lastProbeAt = lastProbeAt;
  }
  const healthState = resolveChannelHealthState(snapshot, {
    channelId: params.plugin.id,
    now: Date.now(),
    staleEventThresholdMs: DEFAULT_CHANNEL_STALE_EVENT_THRESHOLD_MS,
    channelConnectGraceMs: DEFAULT_CHANNEL_CONNECT_GRACE_MS,
  });
  if (healthState !== undefined) {
    snapshot.healthState = healthState;
  }

  const summary =
    probeAccount !== undefined && params.plugin.status?.buildChannelSummary
      ? await params.plugin.status.buildChannelSummary({
          account: probeAccount,
          cfg: params.cfg,
          defaultAccountId: params.accountId,
          snapshot,
        })
      : undefined;
  if (performance.now() >= params.deadlineAtMs) {
    return timedOut();
  }
  const record = redactChannelStatusSummaryBaseUrl(
    summary && typeof summary === "object"
      ? ({ ...snapshot, ...summary } as ChannelAccountHealthSummary)
      : ({
          ...snapshot,
          accountId: params.accountId,
        } satisfies ChannelAccountHealthSummary),
  );
  if (record.configured === undefined && probeAccount !== undefined) {
    record.configured = configured;
  }
  if (params.includeSensitive && record.probe === undefined && probe !== undefined) {
    record.probe = probe;
  }
  if (!params.includeSensitive) {
    const summaryProbeFailure = buildNonSensitiveProbeFailure(params.plugin.id, record.probe);
    const safeProbeFailure = summaryProbeFailure ?? nonSensitiveProbeFailure;
    if (safeProbeFailure) {
      record.probe = safeProbeFailure;
    } else {
      delete record.probe;
    }
  }
  if (record.lastProbeAt === undefined && lastProbeAt) {
    record.lastProbeAt = lastProbeAt;
  }
  record.accountId = params.accountId;
  return record;
}

async function runHealthAccountWithinDeadline(
  params: Omit<Parameters<typeof buildHealthAccountRecord>[0], "deadlineFallback">,
): Promise<ChannelAccountHealthSummary> {
  const deadlineFallback = { record: buildHealthTimeoutRecord(params.accountId) };
  const operation = trackAsyncWork(async () => {
    const permitWait = new AbortController();
    const cancelPermitWait = scheduleAbsoluteDeadline(
      params.deadlineAtMs,
      () => permitWait.abort(),
      monotonicNow,
      { unref: true },
    );
    const release = await healthOperationPermits.acquire({ signal: permitWait.signal });
    cancelPermitWait();
    if (!release) {
      return deadlineFallback.record;
    }
    try {
      return await buildHealthAccountRecord({ ...params, deadlineFallback });
    } catch (error) {
      if (!(error instanceof PluginInstanceUnavailableError)) {
        throw error;
      }
      const { plugin, accountId, runtimeSnapshot } = params;
      return buildRetiredHealthAccount(
        plugin.id,
        runtimeSnapshot?.channelAccounts[plugin.id]?.[accountId] ?? { accountId },
      );
    } finally {
      release();
    }
  });
  const result = await awaitWithinDeadline(() => operation, params.deadlineAtMs, monotonicNow);
  return result === ABSOLUTE_DEADLINE_EXPIRED ? deadlineFallback.record : result;
}

export async function collectGatewayHealthSnapshot(params: {
  audience: HealthSnapshotAudience;
  probe: boolean;
  runtimeSnapshot?: ChannelRuntimeSnapshot;
  eventLoop?: HealthSummary["eventLoop"];
  configReloadHotReloadStatus?: GatewayHotReloadStatus;
  sessionRowProjection?: SessionRowProjection;
  cronState?: Pick<GatewayCronState, "storePath" | "readHeartbeatSummary">;
}): Promise<HealthSummary> {
  const stateContext = captureDeliveryQueueHealthContext();
  const start = performance.now();
  const deadlineAtMs = start + HEALTH_COLLECTION_TIMEOUT_MS;
  const cfg = await readRuntimeHealthConfig();
  const { defaultAgentId, ordered } = resolveHealthAgentOrder(cfg);
  const channelBindings = buildChannelAccountBindings(cfg);
  const agentSummaries = await prepareHealthAgentSummaries(
    cfg,
    { defaultAgentId, ordered },
    params.sessionRowProjection,
    params.cronState,
  );

  const includeSensitive = params.audience === "admin";
  const channels: Record<string, ChannelHealthSummary> = {};
  const plugins = listReadOnlyChannelPluginsForConfig(cfg, {
    includeSetupFallbackPlugins: false,
    includePersistedAuthState: false,
  });
  const channelOrder = plugins.map((plugin) => plugin.id);
  const channelLabels: Record<string, string> = {};
  const readAccounts = (plugin: ChannelPlugin) => {
    const runtime = params.runtimeSnapshot;
    const reloading = runtime?.reloadingChannels?.has(plugin.id) === true;
    if (!reloading) {
      try {
        const accountIds = plugin.config.listAccountIds(cfg);
        return {
          accountIds,
          defaultAccountId: resolveChannelDefaultAccountId({ plugin, cfg, accountIds }),
        };
      } catch (error) {
        if (!(error instanceof PluginInstanceUnavailableError)) {
          throw error;
        }
      }
    }
    const defaultAccountId =
      runtime?.reloadingChannels?.get(plugin.id) ??
      runtime?.channels[plugin.id]?.accountId ??
      DEFAULT_ACCOUNT_ID;
    const recorded = Object.keys(runtime?.channelAccounts[plugin.id] ?? {});
    const recordedIds = recorded.length > 0 ? recorded : [defaultAccountId];
    return { accountIds: reloading ? [] : recordedIds, defaultAccountId, recordedIds };
  };
  const channelPlans: HealthChannelPlan[] = plugins.map((plugin) => {
    channelLabels[plugin.id] = plugin.meta.label ?? plugin.id;
    const { accountIds, defaultAccountId, recordedIds } = readAccounts(plugin);
    const isKnown = (accountId: string) => recordedIds?.includes(accountId) ?? true;
    const boundAccounts = defaultAgentId
      ? (channelBindings.get(plugin.id)?.get(defaultAgentId) ?? []).filter(isKnown)
      : [];
    const preferredAccountId = boundAccounts[0] ?? defaultAccountId;
    const boundAccountIdsAll = Array.from(
      new Set(Array.from(channelBindings.get(plugin.id)?.values() ?? []).flat()),
    );
    const accountIdsToProbe = Array.from(
      new Set(
        [
          preferredAccountId,
          defaultAccountId,
          ...accountIds,
          ...boundAccountIdsAll,
          ...Object.keys(params.runtimeSnapshot?.channelAccounts[plugin.id] ?? {}),
        ].filter((value) => value && value.trim() && isKnown(value)),
      ),
    );
    debugHealth(cfg, "channel", {
      id: plugin.id,
      accountIds,
      defaultAccountId,
      boundAccounts,
      preferredAccountId,
      accountIdsToProbe,
    });
    return {
      plugin,
      defaultAccountId,
      preferredAccountId,
      accountIds: accountIdsToProbe,
      configuredAccountIds: new Set(accountIds),
      accountSummaries: {},
    };
  });
  const accountTasks = channelPlans.flatMap((plan) =>
    plan.accountIds.map((accountId) => ({ plan, accountId })),
  );
  const { results: accountResults } = await runTasksWithConcurrency({
    tasks: accountTasks.map(({ plan, accountId }) => async () => ({
      plan,
      accountId,
      record: await runHealthAccountWithinDeadline({
        plugin: plan.plugin,
        cfg,
        accountId,
        defaultAccountId: plan.defaultAccountId,
        includeSensitive,
        probe: params.probe,
        deadlineAtMs,
        runtimeSnapshot: params.runtimeSnapshot,
        runtimeOnly: !plan.configuredAccountIds.has(accountId),
      }),
    })),
    limit: params.probe ? HEALTH_PROBE_CONCURRENCY : 1,
    throwOnError: true,
  });
  for (const result of accountResults) {
    if (result) {
      result.plan.accountSummaries[result.accountId] = result.record;
    }
  }

  for (const plan of channelPlans) {
    const defaultSummary =
      plan.accountSummaries[plan.preferredAccountId] ??
      plan.accountSummaries[plan.defaultAccountId] ??
      plan.accountSummaries[plan.accountIds[0] ?? plan.preferredAccountId];
    const fallbackSummary =
      defaultSummary ??
      plan.accountSummaries[
        expectDefined(
          Object.keys(plan.accountSummaries)[0],
          "object.keys(account summaries) entry at 0",
        )
      ];
    if (fallbackSummary) {
      channels[plan.plugin.id] = {
        ...fallbackSummary,
        accounts: plan.accountSummaries,
      } satisfies ChannelHealthSummary;
    }
  }

  const pluginHealth = buildPluginHealthSummary(cfg);
  const [contextEngineHealth, deliveryQueueHealth] = await settleCurrentReadPreparations([
    buildContextEngineHealthSummary(),
    buildDeliveryQueueHealthSummary(stateContext),
  ] as const);
  const { agents, sessions } = agentSummaries.publish();
  const summaryAgent = agents.find((agent) => agent.isDefault) ?? agents[0];
  const heartbeatSummaryAgent = agents.find((agent) => agent.heartbeat.enabled) ?? summaryAgent;
  const heartbeatSeconds = heartbeatSummaryAgent?.heartbeat.everyMs
    ? Math.round(heartbeatSummaryAgent.heartbeat.everyMs / 1000)
    : 0;
  return {
    ok: true,
    ts: Date.now(),
    durationMs: Math.floor(performance.now() - start),
    ...(params.eventLoop ? { eventLoop: params.eventLoop } : {}),
    ...(pluginHealth ? { plugins: pluginHealth } : {}),
    ...(contextEngineHealth ? { contextEngines: contextEngineHealth } : {}),
    ...(deliveryQueueHealth ? { deliveryQueues: deliveryQueueHealth } : {}),
    ...(params.configReloadHotReloadStatus
      ? { configReload: { hotReloadStatus: params.configReloadHotReloadStatus } }
      : {}),
    channels,
    channelOrder,
    channelLabels,
    heartbeatSeconds,
    ...(defaultAgentId && summaryAgent ? { defaultAgentId: summaryAgent.agentId } : {}),
    agents,
    sessions,
  };
}

async function readRuntimeHealthConfig(): Promise<OpenClawConfig> {
  const { getRuntimeConfig } = await import("../../config/config.js");
  return getRuntimeConfig();
}
