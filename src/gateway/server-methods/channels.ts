import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  type ChannelsStartParams,
  ErrorCodes,
  validateChannelsStartParams,
  validateChannelsStopParams,
  validateChannelsLogoutParams,
  validateChannelsStatusParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { raceWithTimeout } from "../../../packages/retry/src/index.js";
import { resolveChannelAccount } from "../../channels/account-resolution.js";
import {
  projectSafeChannelAccountSnapshotFields,
  redactChannelStatusSummaryBaseUrl,
} from "../../channels/account-snapshot-fields.js";
import {
  buildChannelAccountSnapshotFromInspection,
  buildChannelAccountSnapshotFromRuntime,
} from "../../channels/account-summary.js";
import { parseAccessGroupAllowFromEntry } from "../../channels/allow-from.js";
import { buildChannelUiCatalog } from "../../channels/plugins/catalog.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import {
  type ChannelId,
  getChannelPlugin,
  normalizeChannelId,
} from "../../channels/plugins/index.js";
import { listReadOnlyChannelPluginsForConfigAsync } from "../../channels/plugins/read-only.js";
import { buildChannelAccountSnapshotFromAccount } from "../../channels/plugins/status.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type {
  ChannelAccountSnapshot,
  ChannelStatusIssue,
} from "../../channels/plugins/types.public.js";
import { resolveUnavailableChannelAccountSnapshot } from "../../channels/status/account-state.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import { getChannelActivity } from "../../infra/channel-activity.js";
import { collectChannelStatusIssues } from "../../infra/channels-status-issues.js";
import { DEFAULT_ACCOUNT_ID } from "../../routing/session-key.js";
import { isAccountEnabled } from "../../shared/account-enabled.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import {
  DEFAULT_CHANNEL_CONNECT_GRACE_MS,
  DEFAULT_CHANNEL_STALE_EVENT_THRESHOLD_MS,
  resolveChannelHealthState,
} from "../channel-health-policy.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { formatForLog } from "../ws-log.js";
import {
  logoutChannelAccount,
  resolveChannelGatewayAccountId,
  type ChannelAccountParams,
  resolveRuntimeAccountSnapshot,
} from "./channels-account.js";
import { respondError, respondUnavailableOnThrow } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandler,
  GatewayRequestHandlers,
  RespondFn,
} from "./types.js";
import { assertValidParams, type Validator } from "./validation.js";

function resolveChannelOperationParams(params: {
  method: "channels.start" | "channels.stop" | "channels.logout";
  rawParams: unknown;
  respond: RespondFn;
  validate: Validator<ChannelsStartParams>;
}): { params: ChannelsStartParams; channelId: ChannelId; plugin: ChannelPlugin } | null {
  const rawParams = params.rawParams;
  if (!assertValidParams(rawParams, params.validate, params.method, params.respond)) {
    return null;
  }
  const rawChannel = rawParams.channel;
  const channelId = normalizeChannelId(rawChannel);
  if (!channelId) {
    respondError(params.respond, ErrorCodes.INVALID_REQUEST, `invalid ${params.method} channel`);
    return null;
  }
  const plugin = getChannelPlugin(channelId);
  if (!plugin) {
    const message =
      params.method === "channels.start"
        ? `unknown channel: ${formatForLog(rawChannel)}`
        : params.method === "channels.stop"
          ? `unknown channel ${channelId}`
          : `channel ${channelId} does not support logout`;
    respondError(params.respond, ErrorCodes.INVALID_REQUEST, message);
    return null;
  }
  const unsupported =
    params.method === "channels.start" && !plugin.gateway?.startAccount
      ? "start"
      : params.method === "channels.logout" && !plugin.gateway?.logoutAccount
        ? "logout"
        : undefined;
  if (unsupported) {
    respondError(
      params.respond,
      ErrorCodes.INVALID_REQUEST,
      `channel ${channelId} does not support ${unsupported}`,
    );
    return null;
  }
  return { params: rawParams, channelId, plugin };
}

function channelAccountOperationHandler(
  method: "channels.start" | "channels.stop",
  validate: Validator<ChannelsStartParams>,
  run: (params: ChannelAccountParams) => Promise<unknown>,
): GatewayRequestHandler {
  return async ({ params, respond, context }) => {
    const resolved = resolveChannelOperationParams({
      method,
      rawParams: params,
      respond,
      validate,
    });
    if (!resolved) {
      return;
    }
    await respondUnavailableOnThrow(respond, async () => {
      respond(
        true,
        await run({
          channelId: resolved.channelId,
          accountId: resolved.params.accountId,
          cfg: context.getRuntimeConfig(),
          context,
          plugin: resolved.plugin,
        }),
        undefined,
      );
    });
  };
}

const CHANNEL_STATUS_MAX_TIMEOUT_MS = 30_000;
const CHANNEL_STATUS_PROBE_CONCURRENCY = 5;

type ChannelStatusResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; timedOut?: boolean };

async function runChannelStatusHook<T>(params: {
  accountId?: string;
  channelId: ChannelId;
  step: "audit" | "probe" | "summary" | "status";
  timeoutMs?: number;
  warnings: string[];
  run: () => T | Promise<T>;
}): Promise<ChannelStatusResult<T>> {
  const timeoutMs = params.timeoutMs;
  const warningPrefix = `${params.channelId}${params.accountId === undefined ? "" : `:${params.accountId}`} ${params.step}`;
  try {
    const pending: Promise<ChannelStatusResult<T>> = Promise.resolve()
      .then(params.run)
      .then((value): ChannelStatusResult<T> => ({ ok: true, value }));
    const result =
      timeoutMs === undefined
        ? await pending
        : await raceWithTimeout(
            pending,
            timeoutMs,
            (): ChannelStatusResult<T> => ({
              ok: false,
              timedOut: true,
              error: `${params.step} timed out after ${timeoutMs}ms`,
            }),
            { ref: false },
          );
    if (!result.ok) {
      params.warnings.push(`${warningPrefix} timed out after ${timeoutMs}ms`);
    }
    return result;
  } catch (error) {
    const message = formatForLog(error);
    params.warnings.push(`${warningPrefix} failed: ${message}`);
    return { ok: false, error: message };
  }
}

function channelStatusFailureMessage(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record.ok !== false || typeof record.error !== "string" || record.error.length === 0) {
    return null;
  }
  return record.error;
}

async function changeChannelAccount(params: ChannelAccountParams, action: "start" | "stop") {
  const accountId = resolveChannelGatewayAccountId(params, () =>
    params.context.getRuntimeSnapshot({ channelId: params.channelId, inspectAccounts: false }),
  );
  const outcomes =
    action === "start"
      ? await params.context.startChannel(params.channelId, accountId, { manual: true })
      : await params.context.stopChannel(params.channelId, accountId);
  const outcome = action === "start" && outcomes ? outcomes.get(accountId) : undefined;
  if (action === "start" && !outcome) {
    throw new Error(`Channel ${params.channelId} did not report a start outcome for ${accountId}`);
  }
  const runtime = params.context.getRuntimeSnapshot({
    channelId: params.channelId,
    inspectAccounts: false,
  });
  const running =
    resolveRuntimeAccountSnapshot({ runtime, channelId: params.channelId, accountId })?.running ===
    true;
  const result = { channel: params.channelId, accountId };
  if (action === "stop") {
    return { ...result, stopped: !running };
  }
  const deferredIssue = resolveDeferredChannelReloadIssue(
    params.context,
    params.channelId,
    accountId,
  );
  return {
    ...result,
    started: running,
    outcome,
    ...(deferredIssue ? { statusIssues: [deferredIssue] } : {}),
  };
}

export const channelsHandlers: GatewayRequestHandlers = {
  "channels.status": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateChannelsStatusParams, "channels.status", respond)) {
      return;
    }
    const probe = params.probe === true;
    const timeoutMs = Math.min(
      Math.max(1000, params.timeoutMs ?? (probe ? CHANNEL_STATUS_MAX_TIMEOUT_MS : 10_000)),
      CHANNEL_STATUS_MAX_TIMEOUT_MS,
    );
    const rawChannel = params.channel;
    const cfg = context.getRuntimeConfig();
    const plugins = await listReadOnlyChannelPluginsForConfigAsync(cfg);
    const requestedChannel =
      rawChannel !== undefined
        ? (normalizeChannelId(rawChannel) ??
          plugins.find((plugin) => plugin.id === rawChannel.trim().toLowerCase())?.id)
        : undefined;
    const selectedPlugins = requestedChannel
      ? plugins.filter((plugin) => plugin.id === requestedChannel)
      : plugins;
    const statusPlugins = selectedPlugins.toSorted((left, right) =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
    );
    if (rawChannel !== undefined && !requestedChannel) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        `unknown channel: ${formatForLog(rawChannel)}`,
      );
      return;
    }
    const inventories = probe
      ? undefined
      : new Map<ChannelPlugin, { accountIds: ReadonlySet<string>; defaultAccountId: string }>();
    const runtime = context.getRuntimeSnapshot({
      channelId: requestedChannel,
      inspectAccounts: false,
      onAccountInventory: inventories
        ? (plugin, config, accountIds, defaultAccountId) => {
            if (config === cfg) {
              inventories.set(plugin, { accountIds, defaultAccountId });
            }
          }
        : undefined,
    });
    const statusWarnings: string[] = [];

    const buildAccountSnapshot = async (
      channelId: ChannelId,
      plugin: ChannelPlugin,
      accountId: string,
      listed: boolean,
      remainingBudget?: () => number,
    ) => {
      const runtimeSnapshot = resolveRuntimeAccountSnapshot({ runtime, channelId, accountId });
      if (!listed && runtimeSnapshot) {
        const snapshot = buildChannelAccountSnapshotFromRuntime(runtimeSnapshot);
        return {
          accountId,
          snapshot:
            resolveUnavailableChannelAccountSnapshot(cfg, {
              channelId,
              accountId,
              runtime: snapshot,
            }) ?? snapshot,
        };
      }
      const unavailable = resolveUnavailableChannelAccountSnapshot(cfg, {
        channelId,
        accountId,
        runtime: runtimeSnapshot,
      });
      const diagnosticSnapshot =
        unavailable ?? (runtimeSnapshot?.enabled === false ? runtimeSnapshot : undefined);
      if (diagnosticSnapshot) {
        return { accountId, snapshot: diagnosticSnapshot };
      }
      if (!remainingBudget) {
        const inspected = plugin.config.inspectAccount?.(cfg, accountId);
        const snapshot = buildChannelAccountSnapshotFromInspection({
          account: inspected,
          accountId,
          runtime: runtimeSnapshot,
        });
        if (snapshot.allowFrom === undefined && hasGatewayAdminScope(client)) {
          const { allowFrom } = projectSafeChannelAccountSnapshotFields({
            allowFrom: asNullableRecord(asNullableRecord(inspected)?.config)?.allowFrom,
          });
          const normalize = plugin.pairing?.normalizeAllowEntry;
          snapshot.allowFrom = allowFrom?.map((entry) =>
            normalize && entry !== "*" && !parseAccessGroupAllowFromEntry(entry)
              ? normalize(entry)
              : entry,
          );
        }
        return { accountId, snapshot };
      }
      remainingBudget();
      const account = await resolveChannelAccount({ plugin, cfg, accountId });
      remainingBudget();
      const enabled = plugin.config.isEnabled?.(account, cfg) ?? isAccountEnabled(account);
      let probeResult: unknown;
      let auditResult: unknown;
      let lastProbeAt: number | null = null;
      for (const step of ["probe", "audit"] as const) {
        if (!enabled || !plugin.status?.[`${step}Account`]) {
          continue;
        }
        remainingBudget();
        if (plugin.config.isConfigured && !(await plugin.config.isConfigured(account, cfg))) {
          continue;
        }
        remainingBudget();
        const result = await runChannelStatusHook({
          channelId,
          accountId,
          step,
          warnings: statusWarnings,
          run: () => {
            return plugin.status![`${step}Account`]!({
              account,
              timeoutMs: remainingBudget(),
              cfg,
              ...(step === "audit" ? { probe: probeResult } : {}),
            });
          },
        });
        if (step === "probe") {
          probeResult = result.ok ? result.value : result;
          lastProbeAt = Date.now();
        } else {
          auditResult = result.ok ? result.value : result;
        }
      }
      remainingBudget();
      const snapshot = await buildChannelAccountSnapshotFromAccount({
        plugin,
        cfg,
        accountId,
        account,
        runtime: runtimeSnapshot,
        probe: probeResult,
        audit: auditResult,
        assertActive: remainingBudget,
      });
      const hookError =
        channelStatusFailureMessage(auditResult) ?? channelStatusFailureMessage(probeResult);
      if (hookError && !snapshot.lastError) {
        snapshot.lastError = hookError;
      }
      if (lastProbeAt) {
        snapshot.lastProbeAt = lastProbeAt;
      }
      return { accountId, account, snapshot };
    };

    const buildChannelAccounts = async (plugin: ChannelPlugin, remainingBudget?: () => number) => {
      const channelId = plugin.id;
      if (runtime.reloadingChannels?.has(channelId)) {
        const defaultAccount = runtime.channels[channelId];
        statusWarnings.push(
          `${channelId}: plugin runtime is paused for reload; reporting recorded account state`,
        );
        return {
          accounts: Object.values(runtime.channelAccounts[channelId] ?? {}),
          defaultAccountId: runtime.reloadingChannels.get(channelId) ?? DEFAULT_ACCOUNT_ID,
          defaultAccount,
          resolvedAccounts: {},
        };
      }
      let inventory = inventories?.get(plugin);
      if (!inventory) {
        const accountIds = plugin.config.listAccountIds(cfg);
        inventory = {
          accountIds: new Set(accountIds),
          defaultAccountId: resolveChannelDefaultAccountId({ plugin, cfg, accountIds }),
        };
      }
      const { accountIds: configuredAccountIdSet, defaultAccountId } = inventory;
      const accountIds = [
        ...new Set([
          ...configuredAccountIdSet,
          ...Object.keys(runtime.channelAccounts[channelId] ?? {}),
        ]),
      ];
      const resolvedAccounts: Record<string, unknown> = {};
      const { results } = await runTasksWithConcurrency({
        tasks: accountIds.map(
          (accountId) => async () =>
            await buildAccountSnapshot(
              channelId,
              plugin,
              accountId,
              configuredAccountIdSet.has(accountId),
              remainingBudget,
            ),
        ),
        limit: remainingBudget ? CHANNEL_STATUS_PROBE_CONCURRENCY : accountIds.length || 1,
        onTaskError: (error, index) => {
          const accountId = accountIds[index] ?? `account ${index + 1}`;
          statusWarnings.push(`${channelId}:${accountId} status failed: ${formatForLog(error)}`);
        },
      });
      const accounts: ChannelAccountSnapshot[] = [];
      for (const result of results) {
        if (result) {
          const { snapshot, accountId } = result;
          const activity = getChannelActivity({ channel: channelId as never, accountId });
          snapshot.lastInboundAt ??= activity.inboundAt;
          snapshot.lastOutboundAt ??= activity.outboundAt;
          snapshot.healthState = resolveChannelHealthState(snapshot, {
            channelId,
            now: Date.now(),
            staleEventThresholdMs: DEFAULT_CHANNEL_STALE_EVENT_THRESHOLD_MS,
            channelConnectGraceMs: DEFAULT_CHANNEL_CONNECT_GRACE_MS,
          });
          if ("account" in result) {
            resolvedAccounts[result.accountId] = result.account;
          }
          accounts.push(result.snapshot);
        }
      }
      const defaultAccount =
        accounts.find((entry) => entry.accountId === defaultAccountId) ??
        accounts.find((entry) => configuredAccountIdSet.has(entry.accountId));
      return { accounts, defaultAccountId, defaultAccount, resolvedAccounts };
    };

    const uiCatalog = buildChannelUiCatalog(selectedPlugins);
    const channelsMap: Record<string, unknown> = {};
    const accountsMap: Record<string, ChannelAccountSnapshot[]> = {};
    const defaultAccountIdMap: Record<string, string> = {};
    const payload: Record<string, unknown> = {
      ts: Date.now(),
      channelOrder: uiCatalog.order,
      channelLabels: uiCatalog.labels,
      channelDetailLabels: uiCatalog.detailLabels,
      channelSystemImages: uiCatalog.systemImages,
      channelMeta: uiCatalog.entries,
      ...(context.getEventLoopHealth ? { eventLoop: context.getEventLoopHealth() } : {}),
      channels: channelsMap,
      channelAccounts: accountsMap,
      channelDefaultAccountId: defaultAccountIdMap,
    };
    const { results: channelResults } = await runTasksWithConcurrency({
      tasks: statusPlugins.map((plugin) => async () => {
        const deadline = performance.now() + timeoutMs;
        const abort = probe ? new AbortController() : undefined;
        const remainingBudget = () => {
          abort?.signal.throwIfAborted();
          const remaining = deadline - performance.now();
          if (remaining <= 0) {
            throw new Error(`status timed out after ${timeoutMs}ms`);
          }
          return Math.floor(remaining);
        };
        const build = async (live: boolean, error?: string) => {
          const { accounts, defaultAccountId, defaultAccount, resolvedAccounts } =
            await buildChannelAccounts(plugin, live ? remainingBudget : undefined);
          if (error) {
            for (const account of accounts) {
              account.lastError ||= error;
            }
          }
          const fallbackSummary = (lastError = defaultAccount?.lastError) => ({
            ...(!live ? defaultAccount : undefined),
            configured: defaultAccount?.configured ?? (live ? false : undefined),
            ...(lastError ? { lastError } : {}),
          });
          let summary: unknown = fallbackSummary();
          if (
            performance.now() < deadline &&
            plugin.status?.buildChannelSummary &&
            Object.hasOwn(resolvedAccounts, defaultAccountId)
          ) {
            const summaryResult = await runChannelStatusHook({
              step: "summary",
              channelId: plugin.id,
              warnings: statusWarnings,
              run: () => {
                remainingBudget();
                return plugin.status!.buildChannelSummary!({
                  account: resolvedAccounts[defaultAccountId],
                  cfg,
                  defaultAccountId,
                  snapshot: defaultAccount ?? { accountId: defaultAccountId },
                });
              },
            });
            summary = summaryResult.ok
              ? redactChannelStatusSummaryBaseUrl(summaryResult.value)
              : fallbackSummary(summaryResult.error);
          }
          return { pluginId: plugin.id, summary, accounts, defaultAccountId };
        };
        if (!probe) {
          return await build(false);
        }
        const result = await runChannelStatusHook({
          step: "status",
          channelId: plugin.id,
          timeoutMs,
          warnings: statusWarnings,
          run: () => build(true),
        });
        if (result.ok && performance.now() < deadline) {
          return result.value;
        }
        abort?.abort();
        const error = result.ok ? `status timed out after ${timeoutMs}ms` : result.error;
        if (result.ok) {
          statusWarnings.push(`${plugin.id} ${error}`);
        }
        return await build(false, error);
      }),
      limit: probe ? CHANNEL_STATUS_PROBE_CONCURRENCY : selectedPlugins.length || 1,
      onTaskError: (error, index) => {
        const channelId = statusPlugins[index]?.id ?? `channel ${index + 1}`;
        statusWarnings.push(`${channelId} channel status failed: ${formatForLog(error)}`);
      },
    });
    for (const result of channelResults) {
      if (result) {
        channelsMap[result.pluginId] = result.summary;
        accountsMap[result.pluginId] = result.accounts;
        defaultAccountIdMap[result.pluginId] = result.defaultAccountId;
      }
    }
    const issues: ChannelStatusIssue[] = [];
    for (const plugin of statusPlugins) {
      try {
        issues.push(
          ...collectChannelStatusIssues(payload, [
            runtime.reloadingChannels?.has(plugin.id) ? { id: plugin.id } : plugin,
          ]),
        );
      } catch (error) {
        statusWarnings.push(`${plugin.id} status diagnostics failed: ${formatForLog(error)}`);
      }
      const defaultAccountId = defaultAccountIdMap[plugin.id];
      const deferredIssue = resolveDeferredChannelReloadIssue(
        context,
        plugin.id,
        typeof defaultAccountId === "string" ? defaultAccountId : DEFAULT_ACCOUNT_ID,
      );
      if (deferredIssue) {
        issues.push(deferredIssue);
      }
    }
    payload.statusIssues = issues.slice(0, 50);
    if (statusWarnings.length > 0) {
      payload.partial = true;
      payload.warnings = statusWarnings.toSorted().slice(0, 50);
    }

    respond(true, payload, undefined);
  },
  "channels.start": channelAccountOperationHandler(
    "channels.start",
    validateChannelsStartParams,
    (params) => changeChannelAccount(params, "start"),
  ),
  "channels.stop": channelAccountOperationHandler(
    "channels.stop",
    validateChannelsStopParams,
    (params) => changeChannelAccount(params, "stop"),
  ),
  "channels.logout": async (invocation) => {
    const { params, respond, context } = invocation;
    const resolved = resolveChannelOperationParams({
      method: "channels.logout",
      rawParams: params,
      respond,
      validate: validateChannelsLogoutParams,
    });
    if (!resolved) {
      return;
    }
    const { params: parsedParams, channelId, plugin } = resolved;
    const accountId = parsedParams.accountId;
    const methodRegistry = context.getGatewayMethodRegistry?.();
    const requestAuthority = readGatewayRequestMutationAuthority(invocation);
    const snapshot = await readConfigFileSnapshot();
    if (!snapshot.valid) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "config invalid; fix it before logging out",
      );
      return;
    }
    await respondUnavailableOnThrow(respond, async () => {
      respond(
        true,
        await logoutChannelAccount({
          channelId,
          accountId,
          cfg: context.getRuntimeConfig(),
          context,
          plugin,
          methodRegistry,
          assertRequestCurrent: requestAuthority.assertCurrent,
        }),
        undefined,
      );
    });
  },
};

function resolveDeferredChannelReloadIssue(
  context: GatewayRequestContext,
  channel: ChannelId,
  accountId: string,
): ChannelStatusIssue | undefined {
  const deferred = context.getDeferredChannelReloads?.().find((entry) => entry.channel === channel);
  if (!deferred) {
    return undefined;
  }
  return {
    channel,
    accountId,
    kind: "config",
    message: deferred.publicationPending
      ? "Channel configuration reload is deferred while active work finishes. The previous configuration is still in use."
      : "Channel reload is deferred while active work finishes.",
    fix: "Wait for active work to finish, then refresh channel status. Stopping and starting the channel does not apply unpublished configuration.",
  };
}
