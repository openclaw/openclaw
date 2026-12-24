import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { RetrySupervisor } from "../../packages/retry/src/index.js";
import { isChannelAccountExplicitlyDisabled } from "../channels/account-config-enabled.js";
import { describeChannelAccount, resolveChannelAccount } from "../channels/account-resolution.js";
import { getCredentialUnavailableDiagnostics } from "../channels/account-snapshot-fields.js";
import {
  buildChannelAccountSnapshotFromInspection,
  buildChannelAccountSnapshotFromRuntime,
  resolveChannelAccountEnabled,
} from "../channels/account-summary.js";
import { resolveChannelDefaultAccountId } from "../channels/plugins/helpers.js";
import {
  getLoadedChannelPluginEntryById,
  listLoadedChannelPluginsForRegistry,
} from "../channels/plugins/registry-loaded.js";
import type { ChannelGatewayContextV2 } from "../channels/plugins/types.adapters.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { ChannelAccountSnapshot, ChannelId } from "../channels/plugins/types.public.js";
import {
  applyChannelAccountState,
  resolveChannelAccountState,
  resolveUnavailableChannelAccountSnapshot,
} from "../channels/status/account-state.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withGatewayNativeApprovalRuntime } from "../infra/approval-gateway-runtime-context.js";
import type { GatewayNativeApprovalMethod } from "../infra/approval-gateway-runtime-methods.js";
import type { GatewayNativeApprovalRuntime } from "../infra/approval-gateway-runtime.types.js";
import { startChannelApprovalHandlerBootstrap } from "../infra/approval-handler-bootstrap.js";
import { type BackoffPolicy, sleepWithAbort } from "../infra/backoff.js";
import {
  createTaskScopedChannelRuntime,
  registerChannelRuntimeContext,
} from "../infra/channel-runtime-context.js";
import { formatErrorMessage } from "../infra/errors.js";
import { formatGatewayCrashLoopManualChannelStartHint } from "../infra/gateway-boot-lifecycle.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { resetDirectoryCache } from "../infra/outbound/target-resolver.js";
import {
  createSubsystemLogger,
  runtimeForLogger,
  type SubsystemLogger,
} from "../logging/subsystem.js";
import { createPluginRuntimeCapabilityLease } from "../plugins/capability-lease.js";
import {
  createPluginHttpRouteHandoff,
  withPluginHttpRouteRegistry,
} from "../plugins/http-registry.js";
import { runPluginCleanup } from "../plugins/plugin-instance-scope.js";
import type { PluginRegistry } from "../plugins/registry.js";
import {
  withPluginRuntimeGatewayContextResolver,
  withPluginRuntimeRegistryScope,
} from "../plugins/runtime/gateway-request-scope.js";
import type { PluginRuntimeChannel } from "../plugins/runtime/types-channel.js";
import { withPluginServiceScheduler } from "../plugins/service-scheduler-binding.js";
import type { PluginServiceSchedulerV1 } from "../plugins/service-scheduler.types.js";
import { normalizeAccountId } from "../routing/session-key.js";
import type { RuntimeEnv } from "../runtime.js";
import {
  assertSecretOwnerAvailable,
  clearActiveCredentialDegradedOwner,
  setActiveCredentialDegradedOwner,
} from "../secrets/runtime-degraded-state.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveChannelHealthMonitorEnabled } from "./channel-health-policy.js";
import {
  channelStartFailurePatch,
  sanitizeAbortedTaskStatusPatch,
} from "./channel-status-patches.js";
import { waitForChannelStopGracefully } from "./channel-stop-timeout.js";
import {
  captureChannelAccountRestart,
  createChannelAccountLifetime,
  runChannelAccountStop,
} from "./server-channel-account-lifetime.js";
import { createChannelAutostartRecovery } from "./server-channel-autostart-recovery.js";
import type { ChannelRuntimeStore } from "./server-channel-runtime-store.js";
import type {
  ChannelAccountStartOutcome,
  ChannelAccountLifecycle,
  ChannelAccountStopOutcome,
  ChannelAccountStopState,
  ChannelRuntimeSnapshot,
  ChannelRuntimeSnapshotOptions,
  StartChannelOptions,
  StopChannelOptions,
} from "./server-channel-runtime.types.js";
import {
  pauseChannelStarts,
  reloadOwnsStart,
  startChannelAccounts,
} from "./server-channel-start-fence.js";
import {
  runChannelAccountMonitor,
  runChannelAccountStartup,
  waitForChannelStartupHandoff,
  waitForDeferredAccountStart,
} from "./server-channel-startup.js";
import type { GatewayContextResolver } from "./server-methods/types.js";

const RESTART_POLICY: BackoffPolicy = {
  initialMs: 5_000,
  maxMs: 5 * 60_000,
  factor: 2,
  jitter: 0.1,
};
const MAX_RESTARTS = 10;
const CHANNEL_STABLE_RUN_MS = RESTART_POLICY.maxMs;
const CHANNEL_STOP_ABORT_TIMEOUT_MS = 5_000;
const CHANNEL_APPROVAL_GATEWAY_RUNTIME_CONTEXT_CAPABILITY = "approval.gateway";

export type ChannelAutostartSuppression = {
  reason: "crash-loop-breaker";
  message: string;
};

type GatewayStartupTrace = {
  measure: <T>(name: string, run: () => T | Promise<T>) => Promise<T>;
};

type ChannelManagerOptions = {
  scheduler: GatewayScheduler;
  getRuntimeConfig: () => OpenClawConfig;
  getPluginRegistry: () => PluginRegistry;
  resolveGatewayContext?: GatewayContextResolver;
  channelLogs: Partial<Record<ChannelId, SubsystemLogger>>;
  channelRuntimeEnvs: Partial<Record<ChannelId, RuntimeEnv>>;
  channelRuntime?: PluginRuntimeChannel;
  resolveChannelRuntime?: () => PluginRuntimeChannel | Promise<PluginRuntimeChannel>;
  startupTrace?: GatewayStartupTrace;
  deferStartupAccountStartsUntil?: Promise<void>;
  getNativeApprovalRuntime?: () => GatewayNativeApprovalRuntime | undefined;
  ambientAutostartSuppressedChannelIds?: ReadonlySet<string>;
  tryRecoverAutostartSuppression?: (signal: AbortSignal) => Promise<number | undefined>;
  isClosing?: () => boolean;
};

export type ChannelManager = ChannelAccountLifecycle & {
  getRuntimeSnapshot: (options?: ChannelRuntimeSnapshotOptions) => ChannelRuntimeSnapshot;
  pauseChannelStarts: (channelIds: Iterable<ChannelId>) => ReturnType<typeof pauseChannelStarts>;
  startChannels: () => Promise<void>;
  releaseChannelRouteHandoffs: (channel: ChannelId, accountId?: string) => void;
  setAutostartSuppression: (suppression: ChannelAutostartSuppression | null) => void;
  getAutostartSuppression: () => ChannelAutostartSuppression | null;
  recoverAutostartSuppression: (signal?: AbortSignal) => Promise<number | undefined> | undefined;
  setAmbientAutostartSuppressedChannelIds: (channelIds: ReadonlySet<string>) => void;
  isAmbientAutostartSuppressed: (channelId: string) => boolean;
  markChannelLoggedOut: (channelId: ChannelId, cleared: boolean, accountId?: string) => void;
  isAutoRestartScheduled: (channelId: ChannelId, accountId: string) => boolean;
  isHealthMonitorEnabled: (channelId: ChannelId, accountId: string) => boolean;
};

function channelSectionStoresAccount(
  cfg: OpenClawConfig,
  plugin: ChannelPlugin,
  accountId: string,
): boolean {
  const section = asOptionalRecord(cfg.channels?.[plugin.id]);
  if (!section || !plugin.config.deleteAccount) {
    return false;
  }
  // Without a sibling, deleting the default account drops shared settings such as dmPolicy too.
  const accounts = { ...asOptionalRecord(section.accounts), "stop-probe": {} };
  const keepsAll = (before: Record<string, unknown>, after: unknown) => {
    const kept = asOptionalRecord(after);
    return Object.entries(before).every(([key, value]) => isDeepStrictEqual(value, kept?.[key]));
  };
  try {
    const next = plugin.config.deleteAccount({
      cfg: structuredClone({
        ...cfg,
        channels: { ...cfg.channels, [plugin.id]: { ...section, accounts } },
      }),
      accountId: normalizeAccountId(accountId),
    }).channels?.[plugin.id];
    const { accounts: _accounts, ...settings } = section;
    return !keepsAll(settings, next) || !keepsAll(accounts, next?.accounts);
  } catch {
    return false;
  }
}

export function createChannelManager(opts: ChannelManagerOptions): ChannelManager & {
  pruneInactiveChannelAccountState: (activeChannelIds: ReadonlySet<ChannelId>) => void;
  resolveRuntimeAccountId: (channelId: ChannelId, accountId: string) => string | undefined;
  hasCurrentAccountTask: (channelId: ChannelId, accountId: string) => boolean;
} {
  const {
    getRuntimeConfig,
    channelLogs,
    channelRuntimeEnvs,
    channelRuntime,
    resolveChannelRuntime,
    getPluginRegistry,
    startupTrace,
  } = opts;

  const withRegistry = <T>(run: (registry: PluginRegistry) => T): T => {
    const registry = getPluginRegistry();
    return withPluginRuntimeRegistryScope(registry, () => run(registry));
  };
  const getChannelPlugin = (channelId: ChannelId) =>
    getLoadedChannelPluginEntryById(channelId, getPluginRegistry())?.plugin;
  const channelStores = new Map<ChannelId, ChannelRuntimeStore>();
  const restarts = new Map<string, RetrySupervisor>();
  const manuallyStopped = new Map<string, "configured" | "ambient" | "removed">();
  const recoveryStopTimedOut = new Set<string>();
  const pendingAutoRestarts = new Set<string>();
  let autostartSuppression: ChannelAutostartSuppression | null = null;
  let ambientAutostartSuppressedChannelIds = new Set(
    opts.ambientAutostartSuppressedChannelIds ?? [],
  );

  const restartKey = (channelId: ChannelId, accountId: string) => `${channelId}:${accountId}`;
  const releaseRouteHandoff = (
    store: ChannelRuntimeStore,
    accountId: string,
    expected = store.routeHandoffs.get(accountId),
  ): void => {
    if (expected && store.routeHandoffs.get(accountId) === expected) {
      expected.release();
      store.routeHandoffs.delete(accountId);
    }
  };
  const releaseChannelRouteHandoffs = (channelId: ChannelId, accountId?: string): void => {
    const store = getStore(channelId);
    for (const id of accountId ? [accountId] : store.routeHandoffs.keys()) {
      if (!store.tasks.has(id) || store.lifetimes.get(id)?.abort.signal.aborted !== false) {
        releaseRouteHandoff(store, id);
      }
    }
  };
  const ensureChannelLog = (channelId: ChannelId): SubsystemLogger => {
    channelLogs[channelId] ??= createSubsystemLogger("channels").child(channelId);
    return channelLogs[channelId];
  };
  const ensureChannelRuntime = (channelId: ChannelId): RuntimeEnv => {
    channelRuntimeEnvs[channelId] ??= runtimeForLogger(ensureChannelLog(channelId));
    return channelRuntimeEnvs[channelId];
  };

  const getStore = (channelId: ChannelId): ChannelRuntimeStore => {
    const existing = channelStores.get(channelId);
    if (existing) {
      return existing;
    }
    const next: ChannelRuntimeStore = {
      lifetimes: new Map(),
      routeHandoffs: new Map(),
      starting: new Map(),
      stops: new Map(),
      tasks: new Map(),
      runtimes: new Map(),
    };
    channelStores.set(channelId, next);
    return next;
  };

  const getRuntime = (channelId: ChannelId, accountId: string): ChannelAccountSnapshot => {
    const store = getStore(channelId);
    return (
      store.runtimes.get(accountId) ?? {
        ...getChannelPlugin(channelId)?.status?.defaultRuntime,
        accountId,
      }
    );
  };

  const setRuntime = (
    channelId: ChannelId,
    accountId: string,
    patch: Omit<ChannelAccountSnapshot, "accountId">,
  ): ChannelAccountSnapshot => {
    const store = getStore(channelId);
    const current = getRuntime(channelId, accountId);
    const hasExplicitReadyRecovery =
      Object.hasOwn(patch, "lifecycle") &&
      patch.lifecycle === "ready" &&
      Object.hasOwn(patch, "terminalDisconnect") &&
      patch.terminalDisconnect === undefined;
    const lifecycle =
      current.lifecycle === "blocked" &&
      current.terminalDisconnect === true &&
      patch.lifecycle !== "starting" &&
      !hasExplicitReadyRecovery
        ? "blocked"
        : (patch.lifecycle ??
          (patch.restartPending === true
            ? "recovering"
            : patch.connected === true
              ? "ready"
              : undefined));
    const next = { ...current, ...patch, ...(lifecycle ? { lifecycle } : {}), accountId };
    store.runtimes.set(accountId, next);
    return next;
  };

  const setRuntimeFromTaskStatus = (
    channelId: ChannelId,
    accountId: string,
    patch: ChannelAccountSnapshot,
    abortSignal: AbortSignal,
  ): ChannelAccountSnapshot => {
    const safePatch = abortSignal.aborted
      ? sanitizeAbortedTaskStatusPatch(patch, getRuntime(channelId, accountId))
      : patch;
    const next = setRuntime(channelId, accountId, safePatch);
    if (!abortSignal.aborted && (next.lifecycle === "ready" || patch.terminalDisconnect === true)) {
      releaseRouteHandoff(getStore(channelId), accountId);
    }
    return next;
  };

  const setStoppedRuntime = (
    channelId: ChannelId,
    accountId: string,
    patch: Omit<ChannelAccountSnapshot, "accountId" | "running"> = {},
  ): ChannelAccountSnapshot => {
    const current = getRuntime(channelId, accountId);
    return setRuntime(channelId, accountId, {
      running: false,
      lifecycle: patch.restartPending === true ? "recovering" : "stopped",
      ...(typeof current.connected === "boolean" ? { connected: false } : {}),
      ...patch,
    });
  };

  const createAccountContext = (
    channelId: ChannelId,
    accountId: string,
    cfg: OpenClawConfig,
    account: unknown,
    abortSignal: AbortSignal,
    scheduler: PluginServiceSchedulerV1,
  ): Omit<ChannelGatewayContextV2, "setStatus"> => ({
    cfg,
    accountId,
    account,
    abortSignal,
    scheduler,
    runtime: ensureChannelRuntime(channelId),
    log: ensureChannelLog(channelId),
    getStatus: () => getRuntime(channelId, accountId),
  });
  const measureStartup = async <T>(name: string, run: () => T | Promise<T>): Promise<T> => {
    return startupTrace ? startupTrace.measure(name, run) : await run();
  };

  const evictStaleChannelAccountState = (
    channelId: ChannelId,
    store: ChannelRuntimeStore,
    accountIds: readonly string[],
  ) => {
    const activeAccountIds = new Set(accountIds);
    for (const id of store.routeHandoffs.keys()) {
      if (!activeAccountIds.has(id)) {
        releaseRouteHandoff(store, id);
      }
    }
    for (const id of store.runtimes.keys()) {
      if (
        activeAccountIds.has(id) ||
        store.lifetimes.has(id) ||
        store.starting.has(id) ||
        store.stops.has(id) ||
        store.tasks.has(id)
      ) {
        continue;
      }
      store.runtimes.delete(id);
      clearActiveCredentialDegradedOwner("account", restartKey(channelId, normalizeAccountId(id)));
      const key = restartKey(channelId, id);
      restarts.delete(key);
      manuallyStopped.delete(key);
      recoveryStopTimedOut.delete(key);
    }
  };

  const pruneInactiveChannelAccountState = (activeChannelIds: ReadonlySet<ChannelId>): void => {
    for (const [channelId, store] of channelStores) {
      if (!activeChannelIds.has(channelId)) {
        evictStaleChannelAccountState(channelId, store, []);
      }
    }
  };

  const startChannelProcessOwned = async (
    registry: PluginRegistry,
    channelId: ChannelId,
    accountId?: string,
    optsValue: StartChannelOptions = {},
  ): Promise<ReadonlyMap<string, ChannelAccountStartOutcome>> => {
    const store = getStore(channelId);
    const registration = getLoadedChannelPluginEntryById(channelId, registry);
    const plugin = registration?.plugin;
    const assertStartCurrent = () => {
      if (store.startFence?.state === "paused" || getChannelPlugin(channelId) !== plugin) {
        throw new Error("Channel plugins are reloading; retry the start after reload completes.");
      }
    };
    assertStartCurrent();
    const startAccount = plugin?.gateway?.startAccount;
    if (!startAccount) {
      for (const id of accountId ? [accountId] : store.routeHandoffs.keys()) {
        releaseRouteHandoff(store, id);
      }
      return accountId
        ? new Map([[accountId, { status: "skipped", reason: "unsupported" }]])
        : new Map();
    }
    const { preserveRestartAttempts = false, preserveManualStop = false } = optsValue;
    const cfg = getRuntimeConfig();
    resetDirectoryCache({ cfg, channel: channelId, accountId });
    const requestedAccountIds = accountId
      ? [accountId]
      : await measureStartup(`channels.${channelId}.list-accounts`, () =>
          plugin.config.listAccountIds(cfg),
        );
    assertStartCurrent();
    if (!accountId) {
      evictStaleChannelAccountState(channelId, store, requestedAccountIds);
    }
    const accountIds =
      optsValue.reason === "autostart-recovery" && store.startFence
        ? requestedAccountIds.filter((id) => !reloadOwnsStart(store.startFence, id))
        : requestedAccountIds;
    if (accountIds.length === 0) {
      return new Map();
    }
    const startOutcomes = new Map<string, ChannelAccountStartOutcome>();
    const suppression = autostartSuppression;
    if (
      optsValue.manual !== true &&
      (suppression || ambientAutostartSuppressedChannelIds.has(channelId))
    ) {
      if (suppression) {
        const suffix = accountId ? ` account ${accountId}` : "";
        ensureChannelLog(channelId).warn?.(
          `channel autostart suppressed by crash-loop breaker; refusing automatic start for ${channelId}${suffix}. ${formatGatewayCrashLoopManualChannelStartHint({ channelId, ...(accountId ? { accountId } : {}) })}`,
        );
      }
      const reason = suppression ? "autostart-suppressed" : "ambient-suppressed";
      for (const id of accountIds) {
        releaseRouteHandoff(store, id);
        setStoppedRuntime(channelId, id, {
          restartPending: false,
          lastError:
            suppression?.message ??
            "ambient channel credentials suppressed; configure the channel or start the gateway with --ambient-channels",
        });
        startOutcomes.set(id, { status: "skipped", reason });
      }
      return startOutcomes;
    }

    const startup = await startChannelAccounts(
      accountIds,
      optsValue.reason === "plugin-reload" ? store.startFence : undefined,
      async (id) => {
        const rKey = restartKey(channelId, id);
        const setRestartState = (restartPending: boolean, reconnectAttempts = 0) =>
          setRuntime(channelId, id, { restartPending, reconnectAttempts });
        const explicitlyDisabled = isChannelAccountExplicitlyDisabled({
          cfg,
          channel: channelId,
          accountId: id,
        });
        if (explicitlyDisabled) {
          releaseRouteHandoff(store, id);
        }
        const channelConfigured = cfg.channels?.[channelId] !== undefined;
        const manualStop = manuallyStopped.get(rKey);
        if (!channelConfigured && manualStop === "configured") {
          manuallyStopped.set(rKey, "removed");
        }
        if (
          !store.stops.has(id) &&
          (!preserveManualStop ||
            (manualStop === "removed" &&
              channelConfigured &&
              channelSectionStoresAccount(cfg, plugin, id)))
        ) {
          manuallyStopped.delete(rKey);
        }
        for (;;) {
          if (store.stops.has(id)) {
            startOutcomes.set(id, { status: "retry", reason: "stop-in-flight" });
            return;
          }
          if (store.tasks.has(id)) {
            if (!recoveryStopTimedOut.has(rKey)) {
              startOutcomes.set(id, { status: "retry", reason: "task-owned" });
              return;
            }
            if (manuallyStopped.has(rKey)) {
              startOutcomes.set(id, { status: "skipped", reason: "manual-stop" });
              return;
            }
            recoveryStopTimedOut.delete(rKey);
            restarts.delete(rKey);
            store.lifetimes.get(id)?.capabilityLease.revoke();
            store.lifetimes.delete(id);
            store.tasks.delete(id);
            setRestartState(false);
          }
          const existingStart = store.starting.get(id);
          if (!existingStart) {
            break;
          }
          await existingStart;
        }

        const startGate = createDeferredCore();
        store.starting.set(id, startGate.promise);

        const routeHandoff = store.routeHandoffs.get(id);
        const lifetime = createChannelAccountLifetime(plugin, registry, opts.scheduler);
        const { abort, capabilityLease, scheduler } = lifetime;
        const startCancelled = () =>
          abort.signal.aborted || manuallyStopped.has(rKey) || opts.isClosing?.();
        store.lifetimes.set(id, lifetime);
        let handedOffTask = false;
        const log = ensureChannelLog(channelId);
        let scopedChannelRuntime: ReturnType<
          typeof createTaskScopedChannelRuntime<PluginRuntimeChannel>
        > | null = null;
        let stopApprovalBootstrap: (() => Promise<void>) | undefined;
        const stopScheduler = async () => {
          try {
            await scheduler.stop();
          } finally {
            capabilityLease.revoke();
          }
        };
        const cleanupTaskScopedApprovalRuntime = async (label: string) => {
          try {
            const scopedRuntime = scopedChannelRuntime;
            scopedChannelRuntime = null;
            const stopBootstrap = stopApprovalBootstrap;
            stopApprovalBootstrap = undefined;
            scopedRuntime?.dispose();
            await stopBootstrap?.();
          } catch (error) {
            log.error?.(`[${id}] ${label}: ${formatErrorMessage(error)}`);
          }
        };
        const skipAccount = (
          reason: "disabled" | "unconfigured" | "unlinked",
          patch: Omit<ChannelAccountSnapshot, "accountId">,
        ) => {
          setRuntime(channelId, id, { ...patch, running: false, restartPending: false });
          startOutcomes.set(id, { status: "skipped", reason });
        };

        try {
          const normalizedId = normalizeAccountId(id);
          const secretOwnerId = restartKey(channelId, normalizedId);
          clearActiveCredentialDegradedOwner("account", secretOwnerId);
          if (
            explicitlyDisabled &&
            (!accountId ||
              plugin.config
                .listAccountIds(cfg)
                .some((listed) => normalizeAccountId(listed) === normalizedId))
          ) {
            skipAccount("disabled", { enabled: false });
            return;
          }
          try {
            assertSecretOwnerAvailable("account", secretOwnerId);
          } catch (error) {
            if (!optsValue.skipUnavailableAccounts) {
              throw error;
            }
            setStoppedRuntime(channelId, id, {
              restartPending: false,
              lastError: formatErrorMessage(error),
            });
            startOutcomes.set(id, { status: "skipped", reason: "secret-unavailable" });
            return;
          }
          const account = await resolveChannelAccount({ plugin, cfg, accountId: id });
          capabilityLease.assertActive("startup");
          if (explicitlyDisabled) {
            assertStartCurrent();
            skipAccount("disabled", { enabled: false });
            return;
          }
          const accountContext = createAccountContext(
            channelId,
            id,
            cfg,
            account,
            abort.signal,
            scheduler,
          );
          if (plugin.gateway?.stopAccount) {
            const stopAccount = plugin.gateway.stopAccount;
            const gateway = plugin.gateway;
            lifetime.teardown = {
              context: accountContext,
              run: (context) =>
                runPluginCleanup(stopAccount, () => stopAccount.call(gateway, context)),
            };
          }
          const described = await describeChannelAccount({ plugin, account, cfg });
          assertStartCurrent();
          capabilityLease.assertActive("startup");
          if (!resolveChannelAccountEnabled({ plugin, account, cfg })) {
            skipAccount("disabled", { enabled: false });
            return;
          }

          const credentialDiagnostics = getCredentialUnavailableDiagnostics(account);
          if (credentialDiagnostics.length > 0) {
            setActiveCredentialDegradedOwner({
              ownerKind: "account",
              ownerId: secretOwnerId,
              state: "unavailable",
              paths: credentialDiagnostics.map((diagnostic) => diagnostic.path),
              refKeys: [],
              reason: "credential file is unavailable",
            });
            assertSecretOwnerAvailable("account", secretOwnerId);
          }

          let configured = true;
          if (plugin.config.isConfigured) {
            configured = await measureStartup(`channels.${channelId}.is-configured`, () =>
              plugin.config.isConfigured!(account, cfg),
            );
          }
          capabilityLease.assertActive("startup");
          if (!configured) {
            skipAccount("unconfigured", { enabled: true, configured: false, linked: undefined });
            return;
          }
          setRuntime(channelId, id, {
            enabled: true,
            configured: true,
            ...(plugin.config.isLinked ? { linked: undefined } : {}),
          });

          const fallbackLinked = described?.linked ?? getRuntime(channelId, id).linked;
          const linkState = plugin.config.isLinked
            ? await measureStartup(`channels.${channelId}.is-linked`, () =>
                plugin.config.isLinked!(account, cfg),
              )
            : fallbackLinked === true
              ? "linked"
              : fallbackLinked === false
                ? "not-linked"
                : undefined;
          capabilityLease.assertActive("startup");
          if (linkState === "not-linked" || linkState === "unknown") {
            skipAccount("unlinked", {
              enabled: true,
              linked: linkState === "not-linked" ? false : undefined,
            });
            return;
          }

          scopedChannelRuntime = await measureStartup(`channels.${channelId}.runtime`, async () =>
            createTaskScopedChannelRuntime({
              channelRuntime:
                registration?.resolveChannelRuntime?.() ??
                channelRuntime ??
                (await resolveChannelRuntime?.()),
            }),
          );
          capabilityLease.assertActive("startup");
          const channelRuntimeForTask = scopedChannelRuntime.channelRuntime;

          if (!preserveRestartAttempts) {
            restarts.delete(rKey);
          }
          try {
            stopApprovalBootstrap = await measureStartup(
              `channels.${channelId}.approval-bootstrap`,
              () =>
                startChannelApprovalHandlerBootstrap({
                  scheduler: opts.scheduler,
                  plugin,
                  cfg,
                  accountId: id,
                  channelRuntime: channelRuntimeForTask,
                  gatewayRuntime: opts.getNativeApprovalRuntime?.(),
                  logger: log,
                }),
            );
          } catch (error) {
            log.error?.(`[${id}] native approval bootstrap failed: ${formatErrorMessage(error)}`);
          }
          assertStartCurrent();
          capabilityLease.assertActive("startup");
          if (startCancelled()) {
            startOutcomes.set(id, { status: "skipped", reason: "manual-stop" });
            return;
          }
          let channelRunDurationMs: number | undefined;
          setRuntime(channelId, id, {
            enabled: true,
            ...(linkState === "linked" ? { linked: true } : {}),
            running: true,
            lifecycle: "starting",
            restartPending: false,
            lastStartAt: Date.now(),
            lastError: null,
            ingressUnavailable: undefined,
            terminalDisconnect: undefined,
            ...(getRuntime(channelId, id).healthState === "plugin-trust-refused"
              ? { healthState: undefined }
              : {}),
            reconnectAttempts: preserveRestartAttempts ? (restarts.get(rKey)?.attempts ?? 0) : 0,
          });
          const task = Promise.resolve().then(async () => {
            if (opts.deferStartupAccountStartsUntil) {
              await waitForDeferredAccountStart(opts.deferStartupAccountStartsUntil, abort.signal);
            } else if (startupTrace) {
              await waitForChannelStartupHandoff();
            }
            if (startCancelled()) {
              return;
            }
            const gatewayApprovalRuntime = opts.getNativeApprovalRuntime?.();
            if (channelRuntimeForTask && gatewayApprovalRuntime) {
              const approvalRuntime: Pick<GatewayNativeApprovalRuntime, "request"> = {
                request: async <T>(
                  method: GatewayNativeApprovalMethod,
                  requestParams: Record<string, unknown>,
                  requestOptions?: { clientDisplayName?: string },
                ): Promise<T> => {
                  if (method !== "approval.resolve") {
                    throw new Error(`channel approval runtime cannot dispatch ${method}`);
                  }
                  return await gatewayApprovalRuntime.request<T>(
                    "approval.resolve",
                    requestParams,
                    requestOptions,
                  );
                },
              };
              registerChannelRuntimeContext({
                channelRuntime: channelRuntimeForTask,
                channelId,
                accountId: id,
                capability: CHANNEL_APPROVAL_GATEWAY_RUNTIME_CONTEXT_CAPABILITY,
                context: approvalRuntime,
                abortSignal: abort.signal,
              });
            }
            let startAccountTask: ReturnType<typeof startAccount> | undefined;
            await measureStartup(`channels.${channelId}.start-account-handoff`, () => {
              if (startCancelled()) {
                return;
              }
              log.info(
                `[${id}] starting account (reason: ${optsValue.reason ?? (optsValue.manual ? "manual" : "requested")})`,
              );
              const runStartAccount = async () => {
                const startedAt = Date.now();
                try {
                  return await withGatewayNativeApprovalRuntime(
                    opts.getNativeApprovalRuntime?.(),
                    () =>
                      startAccount({
                        ...accountContext,
                        setStatus: (next) =>
                          isCurrentTask()
                            ? setRuntimeFromTaskStatus(channelId, id, next, abort.signal)
                            : getRuntime(channelId, id),
                        invalidateDirectoryCache: () =>
                          resetDirectoryCache({ cfg, channel: channelId, accountId: id }),
                        ...(channelRuntimeForTask ? { channelRuntime: channelRuntimeForTask } : {}),
                      }),
                  );
                } finally {
                  channelRunDurationMs = Date.now() - startedAt;
                }
              };
              startAccountTask = withPluginHttpRouteRegistry(
                registry,
                () =>
                  withPluginServiceScheduler(accountContext.scheduler, () =>
                    runChannelAccountMonitor(registry, registration?.pluginId, runStartAccount),
                  ),
                capabilityLease,
              );
            });
            await startAccountTask;
          });
          const settledTask = async () => {
            try {
              await task;
            } finally {
              await stopScheduler();
            }
          };
          const trackedPromise = settledTask()
            .then(() => {
              if (startCancelled() || !isCurrentTask()) {
                return;
              }
              if (getRuntime(channelId, id).terminalDisconnect) {
                return;
              }
              const message = "channel exited without an error";
              setRuntime(channelId, id, { lastError: message });
              log.error?.(`[${id}] ${message}`);
            })
            .catch((err: unknown) => {
              if (!canPublishTaskExit()) {
                return;
              }
              const failure = channelStartFailurePatch(err);
              setRuntime(channelId, id, failure);
              log.error?.(`[${id}] channel exited: ${failure.lastError}`);
            })
            .then(async () => {
              await cleanupTaskScopedApprovalRuntime("channel cleanup failed");
              if (!canPublishTaskExit()) {
                return;
              }
              setStoppedRuntime(channelId, id, {
                lastStopAt: Date.now(),
              });
            })
            .then(async () => {
              if (!canPublishTaskExit()) {
                return;
              }
              const timedOut = recoveryStopTimedOut.delete(rKey);
              if (manuallyStopped.has(rKey)) {
                return;
              }
              if (getRuntime(channelId, id).terminalDisconnect) {
                restarts.delete(rKey);
                setRestartState(false);
                log.info?.(`[${id}] auto-restart skipped, terminal disconnect`);
                return;
              }
              if (timedOut) {
                setRestartState(false);
                releaseTask();
                return;
              }
              if (
                channelRunDurationMs !== undefined &&
                channelRunDurationMs >= CHANNEL_STABLE_RUN_MS
              ) {
                restarts.delete(rKey);
              }
              const restart =
                restarts.get(rKey) ?? new RetrySupervisor(RESTART_POLICY, MAX_RESTARTS);
              restarts.set(rKey, restart);
              const retry = restart.next(opts.scheduler.signal);
              if (!retry) {
                setRestartState(false, restart.attempts);
                log.error?.(`[${id}] giving up after ${MAX_RESTARTS} restart attempts`);
                return;
              }
              log.info?.(
                `[${id}] auto-restart attempt ${restart.attempts}/${MAX_RESTARTS} in ${Math.round(retry.delayMs / 1000)}s`,
              );
              setRestartState(true, restart.attempts);
              pendingAutoRestarts.add(rKey);
              try {
                await sleepWithAbort(retry.delayMs, retry.signal);
                if (retry.signal.aborted || manuallyStopped.has(rKey) || opts.isClosing?.()) {
                  return;
                }
                releaseTask();
                await startChannelInternal(channelId, id, {
                  reason: "auto-restart",
                  preserveRestartAttempts: true,
                  preserveManualStop: true,
                });
              } catch (error) {
                if (!retry.signal.aborted) {
                  const lastError = formatErrorMessage(error);
                  log.error?.(`[${id}] auto-restart failed: ${lastError}`);
                  if (ownsTaskStatus()) {
                    setRuntime(channelId, id, { lastError });
                  }
                }
              } finally {
                if (ownsTaskStatus()) {
                  setStoppedRuntime(channelId, id, {
                    restartPending: false,
                    reconnectAttempts: restart.attempts,
                  });
                }
                pendingAutoRestarts.delete(rKey);
              }
            })
            .finally(() => {
              const ownsHandoff = store.lifetimes.get(id) === lifetime && !abort.signal.aborted;
              releaseTask();
              if (routeHandoff && ownsHandoff) {
                releaseRouteHandoff(store, id, routeHandoff);
              }
            });
          function releaseTask() {
            if (isCurrentTask()) {
              store.tasks.delete(id);
            }
            if (store.lifetimes.get(id) === lifetime && !store.stops.has(id)) {
              store.lifetimes.delete(id);
            }
            abort.abort();
          }
          function isCurrentTask() {
            return store.tasks.get(id) === trackedPromise;
          }
          function ownsTaskStatus() {
            return isCurrentTask() && !store.stops.has(id);
          }
          function canPublishTaskExit() {
            return ownsTaskStatus() && !opts.isClosing?.();
          }
          handedOffTask = true;
          store.tasks.set(id, trackedPromise);
          startOutcomes.set(id, { status: "handed-off" });
        } catch (error) {
          if (capabilityLease.isActive()) {
            setStoppedRuntime(channelId, id, {
              restartPending: false,
              lastError: formatErrorMessage(error),
            });
          }
          throw error;
        } finally {
          if (!handedOffTask) {
            if (routeHandoff && capabilityLease.isActive()) {
              releaseRouteHandoff(store, id, routeHandoff);
            }
            await stopScheduler();
            await cleanupTaskScopedApprovalRuntime("channel startup cleanup failed");
            if (store.lifetimes.get(id) === lifetime && !store.stops.has(id)) {
              store.lifetimes.delete(id);
            }
          }
          if (store.starting.get(id) === startGate.promise) {
            store.starting.delete(id);
          }
          startGate.resolve();
        }
      },
    );
    const failed = startup.find((result) => result.status === "rejected");
    if (failed) {
      throw failed.reason;
    }
    return startOutcomes;
  };

  const startChannelInternal: ChannelManager["startChannel"] = (...args) =>
    runChannelAccountStartup(() =>
      withPluginRuntimeGatewayContextResolver(
        opts.resolveGatewayContext,
        () => withRegistry((registry) => startChannelProcessOwned(registry, ...args)),
        { inheritRequestScope: false },
      ),
    );

  const stopChannelInRegistry = async (
    registry: PluginRegistry,
    channelId: ChannelId,
    accountId?: string,
    optsLocal: StopChannelOptions = {},
  ) => {
    const manual = optsLocal.manual ?? true;
    const retainCleanupOwner = manual || !optsLocal.routeHandoff;
    const plugin = getLoadedChannelPluginEntryById(channelId, registry)?.plugin;
    const store = getStore(channelId);
    if (retainCleanupOwner) {
      releaseChannelRouteHandoffs(channelId, accountId);
    }
    const lifecycleIds = new Set<string>([
      ...store.lifetimes.keys(),
      ...store.starting.keys(),
      ...store.stops.keys(),
      ...store.tasks.keys(),
    ]);
    if (!accountId && lifecycleIds.size === 0) {
      return;
    }
    const cfg = getRuntimeConfig();
    const configuredAccountIds =
      plugin && (!accountId || optsLocal.routeHandoff)
        ? runPluginCleanup(plugin, () => plugin.config.listAccountIds(cfg))
        : [];
    const knownIds = accountId ? [accountId] : new Set([...lifecycleIds, ...configuredAccountIds]);

    const stopOutcomes = await Promise.all(
      Array.from(knownIds, async (id): Promise<ChannelAccountStopOutcome> => {
        const rKey = restartKey(channelId, id);
        if (manual) {
          manuallyStopped.set(
            rKey,
            cfg.channels?.[channelId] === undefined ? "ambient" : "configured",
          );
        }
        restarts.get(rKey)?.cancel();
        const currentStop = store.stops.get(id);
        if (currentStop?.status === "stopping") {
          const outcome = await currentStop.attempt;
          return optsLocal.strict && !currentStop.settled && outcome.status === "fulfilled"
            ? {
                status: "rejected",
                error: new Error(`Channel ${channelId}/${id} still owns running work.`),
              }
            : outcome;
        }

        const runStopAttempt = async (): Promise<ChannelAccountStopOutcome> => {
          const lifetime = store.lifetimes.get(id);
          const retainedCleanup = stopState.cleanup;
          const explicitlyDisabled = isChannelAccountExplicitlyDisabled({
            cfg,
            channel: channelId,
            accountId: id,
          });
          const canHandoff =
            optsLocal.routeHandoff &&
            configuredAccountIds.includes(id) &&
            !explicitlyDisabled &&
            !manuallyStopped.has(rKey);
          if (!canHandoff) {
            releaseRouteHandoff(store, id);
          }
          const task = store.tasks.get(id);
          const fallbackStop =
            !lifetime && !explicitlyDisabled && plugin
              ? runPluginCleanup(plugin, () => {
                  const gateway = plugin.gateway;
                  const stopAccount = gateway?.stopAccount;
                  return gateway && stopAccount
                    ? { gateway, stopAccount, plugin, cfg, accountId: id }
                    : undefined;
                })
              : undefined;
          if (!lifetime && !task && !fallbackStop && !retainedCleanup) {
            stopState.settled = true;
            return { status: "fulfilled" };
          }
          const lease = lifetime?.capabilityLease;
          if (canHandoff && lease) {
            const handoff = store.routeHandoffs.get(id) ?? createPluginHttpRouteHandoff();
            handoff.park(lease);
            store.routeHandoffs.set(id, handoff);
          }
          if (optsLocal.routeHandoff) {
            lease?.revoke();
          }
          lifetime?.abort.abort();
          const log = ensureChannelLog(channelId);
          let outcome: ChannelAccountStopOutcome = { status: "fulfilled" };
          let stopAccountSettled = true;
          const teardown = lifetime?.teardown;
          if (teardown || fallbackStop || retainedCleanup) {
            const stopLease = createPluginRuntimeCapabilityLease("channel account stop");
            try {
              let stopAccountStarted = retainedCleanup !== undefined;
              const stopAccountAttempt =
                retainedCleanup ??
                runChannelAccountStop({
                  registry,
                  rootScheduler: opts.scheduler,
                  lease: stopLease,
                  teardown,
                  fallback: fallbackStop,
                  createFallbackContext: (account, scheduler) =>
                    createAccountContext(
                      channelId,
                      id,
                      cfg,
                      account,
                      new AbortController().signal,
                      scheduler,
                    ),
                  setStatus: (next) =>
                    stopLease.isActive()
                      ? setRuntime(channelId, id, next)
                      : getRuntime(channelId, id),
                  onCleanupStarted: () => {
                    stopAccountStarted = true;
                  },
                  onError: (error) =>
                    log.warn?.(`[${id}] stopAccount failed: ${formatErrorMessage(error)}`),
                });
              stopAccountSettled = await waitForChannelStopGracefully(
                stopAccountAttempt,
                CHANNEL_STOP_ABORT_TIMEOUT_MS,
              );
              if (!stopAccountSettled) {
                if (stopAccountStarted) {
                  stopState.cleanup = stopAccountAttempt;
                }
                log.warn?.(
                  `[${id}] stopAccount exceeded ${CHANNEL_STOP_ABORT_TIMEOUT_MS}ms; continuing stop`,
                );
              } else {
                outcome = await stopAccountAttempt;
                delete stopState.cleanup;
              }
            } catch (error) {
              outcome = { status: "rejected", error };
              log.warn?.(`[${id}] stopAccount failed: ${formatErrorMessage(error)}`);
            } finally {
              stopLease.revoke();
            }
          }
          const stoppedCleanly = await waitForChannelStopGracefully(
            task,
            CHANNEL_STOP_ABORT_TIMEOUT_MS,
          );
          stopState.settled = stopAccountSettled && stoppedCleanly;
          if (!stoppedCleanly) {
            log.warn?.(
              `[${id}] channel stop exceeded ${CHANNEL_STOP_ABORT_TIMEOUT_MS}ms after abort; continuing shutdown`,
            );
          }
          if (
            (!stopAccountSettled && retainCleanupOwner) ||
            (optsLocal.strict && !stopState.settled)
          ) {
            outcome = {
              status: "rejected",
              error: new Error(
                `Channel ${channelId}/${id} ${stoppedCleanly ? "stopAccount did not settle" : "still owns running work"}.`,
              ),
            };
          }
          if ((stoppedCleanly || !retainCleanupOwner) && store.tasks.get(id) === task) {
            store.tasks.delete(id);
          }
          if (!stoppedCleanly && retainCleanupOwner && outcome.status === "fulfilled") {
            const stoppedPatch = {
              restartPending: !manual,
              lastError: `channel stop timed out after ${CHANNEL_STOP_ABORT_TIMEOUT_MS}ms`,
            };
            if (manual) {
              setRuntime(channelId, id, {
                running: true,
                ...stoppedPatch,
              });
            } else {
              setStoppedRuntime(channelId, id, stoppedPatch);
            }
            recoveryStopTimedOut.add(rKey);
            return outcome;
          }
          recoveryStopTimedOut.delete(rKey);
          if (outcome.status === "rejected" && retainCleanupOwner) {
            setRuntime(channelId, id, {
              running: true,
              restartPending: false,
              lastError: formatErrorMessage(outcome.error),
            });
            return outcome;
          }
          if (store.lifetimes.get(id) === lifetime) {
            store.lifetimes.delete(id);
            if (!retainCleanupOwner) {
              store.starting.delete(id);
            }
          }
          setStoppedRuntime(channelId, id, {
            restartPending: false,
            lastStopAt: Date.now(),
            ...(outcome.status === "rejected"
              ? { lastError: formatErrorMessage(outcome.error) }
              : {}),
          });
          return outcome;
        };

        const stopAttempt = Promise.resolve().then(runStopAttempt);
        const stopState: Extract<ChannelAccountStopState, { status: "stopping" }> = {
          status: "stopping",
          attempt: stopAttempt,
          settled: false,
          ...(currentStop?.cleanup ? { cleanup: currentStop.cleanup } : {}),
        };
        store.stops.set(id, stopState);
        const outcome = await stopAttempt;
        if (outcome.status === "rejected" && retainCleanupOwner) {
          store.stops.set(id, {
            ...outcome,
            ...(stopState.cleanup ? { cleanup: stopState.cleanup } : {}),
          });
        } else {
          store.stops.delete(id);
          if (!store.tasks.has(id) && !store.starting.has(id)) {
            store.lifetimes.delete(id);
          }
        }
        return outcome;
      }),
    );
    const failedStop = stopOutcomes.find((outcome) => outcome.status === "rejected");
    if (failedStop) {
      throw failedStop.error;
    }
  };

  const stopChannel: ChannelManager["stopChannel"] = (...args) =>
    withRegistry((registry) => stopChannelInRegistry(registry, ...args));

  const startChannelsWithOptions = async (startOptions: StartChannelOptions = {}) => {
    await Promise.all(
      listLoadedChannelPluginsForRegistry(getPluginRegistry()).map(async (plugin) => {
        if (
          startOptions.reason === "autostart-recovery" &&
          reloadOwnsStart(channelStores.get(plugin.id)?.startFence)
        ) {
          return;
        }
        try {
          await measureStartup(`channels.${plugin.id}.start`, () =>
            startChannelInternal(plugin.id, undefined, {
              reason: "startup",
              preserveManualStop: opts.deferStartupAccountStartsUntil !== undefined,
              ...startOptions,
            }),
          );
        } catch (err) {
          ensureChannelLog(plugin.id).error?.(
            `[${plugin.id}] channel startup failed: ${formatErrorMessage(err)}`,
          );
        }
      }),
    );
  };

  const recoverAutostartSuppression = createChannelAutostartRecovery({
    getSuppression: () => autostartSuppression,
    clearSuppression: () => {
      const message = autostartSuppression?.message;
      autostartSuppression = null;
      if (message === undefined) {
        return;
      }
      for (const [channelId, store] of channelStores) {
        for (const [accountId, runtime] of store.runtimes) {
          if (runtime.lastError === message) {
            setRuntime(channelId, accountId, { lastError: null });
          }
        }
      }
    },
    tryRecover: opts.tryRecoverAutostartSuppression,
    signal: opts.scheduler.signal,
    isClosing: opts.isClosing,
    startChannels: () =>
      startChannelsWithOptions({ reason: "autostart-recovery", preserveManualStop: true }),
  });

  const markChannelLoggedOut = (channelId: ChannelId, cleared: boolean, accountId?: string) => {
    const plugin = getChannelPlugin(channelId);
    if (!plugin) {
      return;
    }
    const resolvedId =
      accountId ?? resolveChannelDefaultAccountId({ plugin, cfg: getRuntimeConfig() });
    const store = getStore(channelId);
    if (store.starting.has(resolvedId) || store.tasks.has(resolvedId)) {
      return;
    }
    const current = getRuntime(channelId, resolvedId);
    setStoppedRuntime(channelId, resolvedId, {
      ...(cleared ? { linked: false } : {}),
      restartPending: false,
      lastError: cleared ? "logged out" : current.lastError,
    });
  };

  const captureChannelSnapshot = (
    plugin: ChannelPlugin,
    { inspectAccounts = true, onAccountInventory }: ChannelRuntimeSnapshotOptions = {},
  ) => {
    const channelId = plugin.id;
    const store = getStore(channelId);
    const cfg = getRuntimeConfig();
    const registry = getPluginRegistry();
    const configuredAccountIds = [...plugin.config.listAccountIds(cfg)];
    const configuredAccountIdSet = new Set(configuredAccountIds);
    const accountIds = [...new Set([...configuredAccountIds, ...store.lifetimes.keys()])];
    const defaultAccountId = resolveChannelDefaultAccountId({
      plugin,
      cfg,
      accountIds: configuredAccountIds,
    });
    onAccountInventory?.(plugin, cfg, configuredAccountIdSet, defaultAccountId);
    const defaultRuntime = { ...plugin.status?.defaultRuntime };
    const accounts = Object.fromEntries(
      accountIds.map((id): [string, ChannelAccountSnapshot] => {
        const runtime = store.runtimes.get(id) ?? { ...defaultRuntime, accountId: id };
        const listed = configuredAccountIdSet.has(id);
        const current = listed ? runtime : buildChannelAccountSnapshotFromRuntime(runtime);
        const unavailable = resolveUnavailableChannelAccountSnapshot(cfg, {
          registry,
          channelId,
          accountId: id,
          runtime: current,
        });
        if (unavailable || !listed || !inspectAccounts) {
          return [id, unavailable ?? { ...current }];
        }
        const inspected = plugin.config.inspectAccount?.(cfg, id);
        if (inspected) {
          return [
            id,
            buildChannelAccountSnapshotFromInspection({
              account: inspected,
              accountId: id,
              runtime: current,
            }),
          ];
        }
        if (plugin.config.resolveAccountAsync || plugin.config.describeAccountAsync) {
          return [id, { ...current }];
        }
        const account = plugin.config.resolveAccount(cfg, id);
        const enabled = resolveChannelAccountEnabled({ plugin, account, cfg });
        const described = plugin.config.describeAccount?.(account, cfg);
        const next = { ...current, accountId: id, enabled };
        applyChannelAccountState(
          next,
          resolveChannelAccountState({
            enabled,
            configured: described?.configured ?? current.configured ?? true,
            linked:
              plugin.config.isLinked || typeof current.linked === "boolean"
                ? current.linked
                : described?.linked,
            runtime: current,
            disabledReason: plugin.config.disabledReason?.(account, cfg),
            unconfiguredReason: plugin.config.unconfiguredReason?.(account, cfg),
            unlinkedReason: plugin.config.unlinkedReason?.(account, cfg),
          }),
        );
        if (described?.mode !== undefined) {
          next.mode = described.mode;
        }
        return [id, next];
      }),
    );
    return {
      listedAccountIds: configuredAccountIdSet,
      accounts,
      defaultAccountId,
      defaultAccount: accounts[defaultAccountId] ?? {
        ...defaultRuntime,
        accountId: defaultAccountId,
      },
    };
  };

  const getRuntimeSnapshot = (
    options: ChannelRuntimeSnapshotOptions = {},
  ): ChannelRuntimeSnapshot => {
    const { channelId } = options;
    const channels: ChannelRuntimeSnapshot["channels"] = {};
    const channelAccounts: ChannelRuntimeSnapshot["channelAccounts"] = {};
    const reloadingChannels = new Map<ChannelId, string | undefined>();
    for (const plugin of listLoadedChannelPluginsForRegistry(getPluginRegistry())) {
      if (channelId !== undefined && plugin.id !== channelId) {
        continue;
      }
      const fence = getStore(plugin.id).startFence;
      const snapshot =
        fence && fence.state !== "published"
          ? fence.snapshot
          : captureChannelSnapshot(plugin, options);
      if (fence?.state === "paused") {
        reloadingChannels.set(plugin.id, snapshot?.defaultAccountId);
      }
      if (snapshot) {
        const accounts =
          snapshot === fence?.snapshot
            ? Object.fromEntries(
                Object.entries(snapshot.accounts).map(
                  ([id, captured]): [string, ChannelAccountSnapshot] => {
                    const runtime = { ...captured, ...getStore(plugin.id).runtimes.get(id) };
                    return [
                      id,
                      buildChannelAccountSnapshotFromInspection({
                        account: runtime,
                        accountId: id,
                        runtime,
                      }),
                    ];
                  },
                ),
              )
            : snapshot.accounts;
        channels[plugin.id] = accounts[snapshot.defaultAccountId] ?? snapshot.defaultAccount;
        channelAccounts[plugin.id] = accounts;
      }
    }
    return { channels, channelAccounts, reloadingChannels };
  };

  const isAccountListed: ChannelManager["isAccountListed"] = (channelId, accountId) => {
    const fence = channelStores.get(channelId)?.startFence;
    return fence && fence.state !== "published"
      ? (fence.snapshot?.listedAccountIds.has(accountId) ?? false)
      : withRegistry(
          (registry) =>
            getLoadedChannelPluginEntryById(channelId, registry)
              ?.plugin.config.listAccountIds(getRuntimeConfig())
              .includes(accountId) ?? false,
        );
  };

  const manager: ReturnType<typeof createChannelManager> = {
    getRuntimeSnapshot,
    pauseChannelStarts: (channelIds) =>
      pauseChannelStarts(channelIds, getStore, (channelId) => {
        const plugin = getChannelPlugin(channelId);
        return plugin ? captureChannelSnapshot(plugin) : undefined;
      }),
    startChannels: () => startChannelsWithOptions(),
    startChannel: startChannelInternal,
    stopChannel,
    captureAccountRestart: (channelId, accountId, reason, options) =>
      captureChannelAccountRestart({
        store: channelStores.get(channelId),
        channelId,
        accountId,
        reason,
        ...options,
        manager,
        log: ensureChannelLog(channelId),
      }),
    releaseChannelRouteHandoffs,
    pruneInactiveChannelAccountState,
    setAutostartSuppression: (suppression) => {
      autostartSuppression = suppression;
    },
    getAutostartSuppression: () => autostartSuppression,
    recoverAutostartSuppression,
    setAmbientAutostartSuppressedChannelIds: (channelIds) => {
      ambientAutostartSuppressedChannelIds = new Set(channelIds);
    },
    isAmbientAutostartSuppressed: (channelId) =>
      ambientAutostartSuppressedChannelIds.has(channelId),
    markChannelLoggedOut,
    isManuallyStopped: (channelId, accountId) =>
      manuallyStopped.has(restartKey(channelId, accountId)),
    hasCurrentAccountTask: (channelId, accountId) => {
      const store = channelStores.get(channelId);
      const lifetime = store?.lifetimes.get(accountId);
      return Boolean(
        store &&
        lifetime &&
        store.tasks.has(accountId) &&
        !store.stops.has(accountId) &&
        !lifetime.abort.signal.aborted &&
        lifetime.capabilityLease.isActive() &&
        lifetime.plugin === getChannelPlugin(channelId),
      );
    },
    isAccountListed,
    resolveRuntimeAccountId: (channelId, accountId) => {
      const matches = [...(channelStores.get(channelId)?.runtimes.keys() ?? [])].filter(
        (id) => normalizeAccountId(id) === accountId,
      );
      return matches.length === 1 ? matches[0] : undefined;
    },
    isAutoRestartScheduled: (channelId, accountId) =>
      pendingAutoRestarts.has(restartKey(channelId, accountId)),
    resetRestartAttempts: (channelId, accountId) => {
      restarts.delete(restartKey(channelId, accountId));
    },
    isHealthMonitorEnabled: (channelId, accountId) =>
      !reloadOwnsStart(channelStores.get(channelId)?.startFence, accountId) &&
      resolveChannelHealthMonitorEnabled(getRuntimeConfig(), channelId, accountId),
  };
  return manager;
}
