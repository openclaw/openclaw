import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { AmbientEnvTriggerPolicy } from "../channels/config-presence.js";
import { allowsProcessHomeSessionScan } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveBundledCodeReloadPluginIds } from "../plugins/bundled-plugin-dev-reload.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { extractPluginInstallRecordsFromInstalledPluginIndex } from "../plugins/installed-plugin-index-install-records.js";
import type {
  ChannelPluginLoadIntent,
  PluginLoadOptions,
  PluginRuntimeRecovery,
} from "../plugins/loader-types.js";
import { loadOpenClawPluginsAsync } from "../plugins/loader.js";
import { loadPluginLookUpTable, type PluginLookUpTable } from "../plugins/plugin-lookup-table.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { getPluginModuleLoaderStats } from "../plugins/plugin-module-loader-cache.js";
import type { ProviderAuthContext } from "../plugins/provider-authentication.types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { capturePluginLifecycleAuthority } from "../plugins/registry-lifecycle.js";
import type { PluginRegistryParams } from "../plugins/registry-types.js";
import {
  bindGatewayContextResolver,
  getGatewayContextLifetime,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  buildPluginRuntimeLoadOptions,
  pluginRuntimeLoaderLogger,
  setPluginRuntimeLoadContext,
  type PluginRuntimeLoadContext,
} from "../plugins/runtime/load-context.js";
import { subscribeRuntimeSessionChanges } from "../plugins/runtime/session-changes.js";
import type {
  CreatePluginRuntimeOptions,
  PluginRuntime,
  RuntimeGatewayRequestOptions,
} from "../plugins/runtime/types.js";
import {
  GatewayDrainingError,
  retainGatewayRootWorkAdmissionContinuationScope,
  tryBeginGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { chatRef } from "../sessions/chat-ref.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { captureEnvironmentKey } from "../shared/environment-key.js";
import { bindInProcessSessionDeliveryGeneration } from "./in-process-session-delivery.js";
import { authorizeOperatorScopesForRequiredScope } from "./method-scopes.js";
import { APPROVALS_SCOPE, normalizeOperatorScopeList } from "./operator-scopes.js";
import type { GatewayNodeInvokeStream } from "./server-methods/shared-types.js";
import type { GatewayContextResolver, GatewayRequestHandler } from "./server-methods/types.js";
import {
  appendTrustedPluginAgentMessage,
  notifyPluginPage,
} from "./server-plugin-agent-message.js";
import { resolveTrustedPluginGitHubAccount } from "./server-plugin-github-account.js";
import {
  dispatchGatewayMethodInProcess,
  dispatchGatewayMethodInProcessRaw,
  getInProcessGatewayRequestContext,
} from "./server-plugin-in-process-dispatch.js";
import {
  readTrustedPluginSessionFacts,
  withTrustedPluginSessionFacts,
} from "./server-plugin-session-facts.js";
import {
  canTrustedOfficialPluginRequestScopes,
  createGatewaySubagentRuntime,
  resolvePluginSubagentOverridePolicies,
  type PluginSubagentOverridePolicies,
} from "./server-plugin-subagent-runtime.js";
import { withTrustedPluginUserProfileIdentity } from "./server-plugin-user-profile.js";
import {
  hasInProcessGatewayContext,
  openGatewayNodeDuplex,
  projectGatewayRuntimeNodes,
} from "./server-plugins-node-runtime.js";
import { resolveRequestedSessionAgentId } from "./session-request-agent.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import { requireSessionRowProjection } from "./session-row-projection-access.js";

export {
  dispatchGatewayMethodInProcess,
  dispatchGatewayMethodInProcessRaw,
  getInProcessGatewayRequestContext,
};
export type { GatewayMethodDispatchResponse } from "./server-plugin-in-process-dispatch.js";
export { runWithOperatorToolGatewayCleanupContext } from "./server-plugin-in-process-dispatch.js";
export { hasInProcessGatewayContext } from "./server-plugins-node-runtime.js";
export {
  appendTrustedPluginAgentMessage,
  notifyPluginPage,
  readTrustedPluginSessionFacts,
  withTrustedPluginSessionFacts,
  withTrustedPluginUserProfileIdentity,
  resolveTrustedPluginGitHubAccount,
};
export { createGatewaySubagentRuntime } from "./server-plugin-subagent-runtime.js";

export async function dispatchTrustedPluginGatewayMethod<T>(
  method: string,
  params: Record<string, unknown> = {},
  options?: RuntimeGatewayRequestOptions,
  resolveGatewayContext?: GatewayContextResolver,
): Promise<T> {
  const scope = getPluginRuntimeGatewayRequestScope();
  const pluginId = scope?.pluginId?.trim();
  if (!scope || !pluginId || !canTrustedOfficialPluginRequestScopes(scope)) {
    throw new Error(
      `Gateway requests are only available to bundled or trusted official plugins. ${
        pluginId ? `Plugin "${pluginId}" is neither.` : "This call carries no plugin identity."
      } See https://docs.openclaw.ai/plugins/sdk-runtime#api-runtime-gateway`,
    );
  }
  if (
    options?.completionOwner !== undefined &&
    (options.completionOwner !== "caller" ||
      method !== "tools.invoke" ||
      params.name !== "sessions_send")
  ) {
    throw new Error('completionOwner must be "caller" on a tools.invoke sessions_send request');
  }
  const syntheticScopes = normalizeOperatorScopeList(options?.scopes);
  let requestParams = params;
  const expectedSession = options?.sessionDeliveryGeneration;
  if (expectedSession) {
    if (method !== "send") {
      throw new Error("Session delivery generation is only valid for Gateway send requests");
    }
    const context = getInProcessGatewayRequestContext(resolveGatewayContext);
    if (!context) {
      throw new Error("Session delivery generation requires an active Gateway");
    }
    const projection = requireSessionRowProjection(context);
    const generation = await withReadySessionRows(
      projection,
      (cfg) => {
        const requested = resolveRequestedSessionAgentId(cfg, expectedSession.sessionKey);
        return requested.ok
          ? [{ key: expectedSession.sessionKey, agentId: requested.agentId }]
          : [];
      },
      (read) => {
        const requested = resolveRequestedSessionAgentId(
          read.state.cfg,
          expectedSession.sessionKey,
        );
        const record = requested.ok
          ? read.describe({ key: expectedSession.sessionKey, agentId: requested.agentId })
          : undefined;
        if (
          !record?.entry.sessionId ||
          record.entry.sessionId !== expectedSession.sessionId ||
          (record.entry.lifecycleRevision ?? undefined) !== expectedSession.lifecycleRevision
        ) {
          throw new Error("Requester session changed during delivery");
        }
        return chatRef({
          agentId: record.agentId,
          storePath: record.storeTarget.storePath,
          sessionKey: record.key,
        });
      },
    );
    requestParams = bindInProcessSessionDeliveryGeneration(params, generation);
  }
  return await dispatchGatewayMethodInProcess<T>(method, requestParams, {
    forceSyntheticClient: true,
    pluginRuntimeOwnerId: pluginId,
    sessionSendCompletionOwner:
      options?.completionOwner === "caller"
        ? {
            pluginId,
            requesterSessionKey: params.sessionKey,
            childSessionKey: asOptionalRecord(params.args)?.sessionKey,
          }
        : undefined,
    ...(method === "plugin.approval.request" && syntheticScopes?.includes(APPROVALS_SCOPE)
      ? { allowHostPluginApprovalRequest: true }
      : {}),
    resolveGatewayContext,
    ...(!scope?.client ? { operatorRoleActor: { kind: "system" as const } } : {}),
    ...(syntheticScopes ? { syntheticScopes } : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options?.signal
      ? {
          signal: AbortSignal.any(
            [options.signal, scope?.signal, getAsyncWorkSignal()].filter(
              (signal): signal is AbortSignal => signal !== undefined,
            ),
          ),
        }
      : {}),
  });
}

export async function openPluginPanelForRequester(
  params: Parameters<PluginRuntime["gateway"]["openPluginPanel"]>[0],
  resolveGatewayContext?: GatewayContextResolver,
): Promise<{ ok: true }> {
  const scope = getPluginRuntimeGatewayRequestScope();
  const registry = scope?.pluginRegistry;
  const record = registry?.plugins.find((candidate) => candidate.id === scope?.pluginId);
  if (!registry || !record) {
    throw new Error("Opening a plugin panel requires a current plugin runtime.");
  }
  const live = capturePluginLifecycleAuthority(registry, record, { admittedRuntime: true });
  const assertCurrent = () => {
    scope?.signal?.throwIfAborted();
    if (!live?.()) {
      throw new Error("Opening a plugin panel requires a current plugin runtime.");
    }
  };
  assertCurrent();
  return await dispatchGatewayMethodInProcess<{ ok: true }>(
    "ui.command",
    {
      sessionKey: params.sessionKey,
      ...(params.agentId ? { agentId: params.agentId } : {}),
      command: {
        kind: "panel",
        panel: "plugin",
        pluginId: record.id,
        panelId: params.panelId,
        open: true,
      },
    },
    {
      pluginRuntimeOwnerId: record.id,
      resolveGatewayContext,
      syntheticScopeMode: "minimum",
      sessionMutationCommitGuard: assertCurrent,
    },
  );
}

type GatewayRuntimeNodes = Awaited<ReturnType<PluginRuntime["nodes"]["list"]>>["nodes"];

export function createGatewayNodesRuntime(
  resolveGatewayContext?: GatewayContextResolver,
  runtimeLifetime?: AbortSignal,
): PluginRuntime["nodes"] {
  const invokeNode = async (
    params: Parameters<PluginRuntime["nodes"]["invoke"]>[0],
    stream?: GatewayNodeInvokeStream,
    signal = params.signal,
  ) => {
    const scope = getPluginRuntimeGatewayRequestScope();
    const pluginId = scope?.pluginId?.trim() || undefined;
    const normalizedScopes = normalizeOperatorScopeList(params.scopes);
    const requestedScopes = canTrustedOfficialPluginRequestScopes({ ...scope, pluginId })
      ? normalizedScopes
      : undefined;
    const callerScopes =
      stream && scope?.client
        ? (normalizeOperatorScopeList(scope.client.connect.scopes) ?? [])
        : undefined;
    if (
      callerScopes &&
      requestedScopes?.some(
        (requestedScope) =>
          !authorizeOperatorScopesForRequiredScope(requestedScope, callerScopes).allowed,
      )
    ) {
      throw new Error("Requested node scopes exceed the authenticated Gateway caller's authority.");
    }
    const syntheticScopes = requestedScopes ?? callerScopes;
    return dispatchGatewayMethodInProcess<unknown>(
      "node.invoke",
      {
        nodeId: params.nodeId,
        command: params.command,
        ...(params.params !== undefined && { params: params.params }),
        timeoutMs: params.timeoutMs,
        idempotencyKey: params.idempotencyKey || randomUUID(),
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      },
      {
        ...(pluginId ? { pluginRuntimeOwnerId: pluginId } : {}),
        nodeInvokeApprovalSessionKey: params.sessionKey,
        ...(syntheticScopes ? { syntheticScopes } : {}),
        ...(stream || syntheticScopes ? { forceSyntheticClient: true } : {}),
        ...(stream ? { nodeInvokeStream: stream } : {}),
        ...(signal ? { signal } : {}),
        resolveGatewayContext,
      },
    );
  };

  return {
    async list(params) {
      const context = getInProcessGatewayRequestContext(resolveGatewayContext);
      const payload = await dispatchGatewayMethodInProcess<{ nodes?: unknown[] }>(
        "node.list",
        {},
        {
          resolveGatewayContext: () => context,
        },
      );
      const nodes = Array.isArray(payload?.nodes) ? payload.nodes : [];
      const filteredNodes =
        params?.connected === true
          ? nodes.filter(
              (node) =>
                typeof node === "object" &&
                (node as { connected?: unknown } | null)?.connected === true,
            )
          : nodes;
      return { nodes: projectGatewayRuntimeNodes(filteredNodes, context) as GatewayRuntimeNodes };
    },
    invoke: invokeNode,
    openDuplex: (params) =>
      openGatewayNodeDuplex({ params, invokeNode, resolveGatewayContext, runtimeLifetime }),
  };
}

export function createProviderAuthNodes(): ProviderAuthContext["nodes"] {
  if (!hasInProcessGatewayContext()) {
    return undefined;
  }
  const nodes = createGatewayNodesRuntime();
  return {
    list: nodes.list,
    invoke: ({ nodeId, command, params, timeoutMs, idempotencyKey, signal }) =>
      nodes.invoke({ nodeId, command, params, timeoutMs, idempotencyKey, signal }),
  };
}

function createGatewayPluginRuntimeBindings(
  resolveGatewayContext: GatewayContextResolver | undefined,
  overridePolicies: PluginSubagentOverridePolicies,
): {
  runtime: Pick<PluginRuntime, "gateway" | "hooks" | "nodes" | "subagent"> &
    Pick<CreatePluginRuntimeOptions, "dispatchReplyFromConfig">;
  retire: () => void;
} {
  const lifetime = new AbortController();
  const signal = resolveGatewayContext
    ? AbortSignal.any([lifetime.signal, getGatewayContextLifetime(resolveGatewayContext).signal])
    : lifetime.signal;
  const resolveBoundGatewayContext = resolveGatewayContext
    ? () => (signal.aborted ? undefined : resolveGatewayContext())
    : undefined;
  if (resolveBoundGatewayContext) {
    bindGatewayContextResolver(resolveBoundGatewayContext, resolveGatewayContext);
  }
  return {
    retire: () => {
      lifetime.abort(new Error("Plugin Gateway runtime retired; duplex invocation cancelled."));
    },
    runtime: {
      dispatchReplyFromConfig: async (params) => {
        const rootScope = retainGatewayRootWorkAdmissionContinuationScope();
        const dispatch = async () => {
          signal.throwIfAborted();
          const { dispatchLowLevelChannelReplyFromConfig } =
            await import("../auto-reply/reply/dispatch-from-config.js");
          signal.throwIfAborted();
          const sessionWorkerPlacementContext = getInProcessGatewayRequestContext(
            resolveBoundGatewayContext,
          );
          const run = async () =>
            await dispatchLowLevelChannelReplyFromConfig({
              ...params,
              ...(sessionWorkerPlacementContext ? { sessionWorkerPlacementContext } : {}),
            });
          return resolveBoundGatewayContext
            ? await withPluginRuntimeGatewayContextResolver(resolveBoundGatewayContext, run)
            : await run();
        };
        if (rootScope) {
          try {
            return await rootScope.run(dispatch);
          } finally {
            rootScope.release();
          }
        }
        signal.throwIfAborted();
        const admission = tryBeginGatewayIndependentRootWorkAdmission("channel:plugin-reply");
        if (!admission) {
          const abortedSignal = params.replyOptions?.abortSignal?.aborted
            ? params.replyOptions.abortSignal
            : params.replyOptions?.turnAdoptionLifecycle?.abortSignal?.aborted
              ? params.replyOptions.turnAdoptionLifecycle.abortSignal
              : undefined;
          if (abortedSignal) {
            const abortModule: {
              DispatchReplyOperationAbortedError: unknown;
              throwIfDispatchInterrupted?: (reason: unknown) => void;
            } = await import("../auto-reply/reply/dispatch-from-config.abort.js");
            signal.throwIfAborted();
            abortModule.throwIfDispatchInterrupted?.(abortedSignal.reason);
            return {
              queuedFinal: false,
              counts: params.dispatcher?.getQueuedCounts() ?? { tool: 0, block: 0, final: 0 },
            };
          }
          throw new GatewayDrainingError();
        }
        try {
          return await admission.run(dispatch);
        } finally {
          admission.release();
        }
      },
      gateway: {
        isAvailable: async () => hasInProcessGatewayContext(resolveBoundGatewayContext),
        request: (method, params, options) =>
          dispatchTrustedPluginGatewayMethod(method, params, options, resolveBoundGatewayContext),
        openPluginPanel: (params) =>
          openPluginPanelForRequester(params, resolveBoundGatewayContext),
        readSessionFacts: (params) =>
          readTrustedPluginSessionFacts(params, resolveBoundGatewayContext),
        withSessionFacts: (select, run) =>
          withTrustedPluginSessionFacts(select, run, resolveBoundGatewayContext),
        notifyPage: (params) => notifyPluginPage(params, resolveBoundGatewayContext),
        appendAgentMessage: (params) =>
          appendTrustedPluginAgentMessage(params, resolveBoundGatewayContext),
        subscribeSessionChanges: subscribeRuntimeSessionChanges,
        withUserProfileIdentity: (params, run) =>
          withTrustedPluginUserProfileIdentity(params, run, resolveBoundGatewayContext),
        resolveGitHubAccount: (params) =>
          resolveTrustedPluginGitHubAccount(
            {
              ...params,
              signal: params.signal ? AbortSignal.any([params.signal, signal]) : signal,
            },
            resolveBoundGatewayContext,
          ),
      },
      hooks: {
        dispatchHookAgentTurn: async (params) => {
          const pluginId = getPluginRuntimeGatewayRequestScope()?.pluginId;
          const gatewayContext = resolveBoundGatewayContext?.();
          if (!pluginId || !gatewayContext?.dispatchHookAgentTurn) {
            throw new Error("Plugin hook runtime requires an active Gateway and plugin identity.");
          }
          return await gatewayContext.dispatchHookAgentTurn(pluginId, params);
        },
      },
      nodes: createGatewayNodesRuntime(resolveBoundGatewayContext, signal),
      subagent: createGatewaySubagentRuntime(resolveBoundGatewayContext, overridePolicies, signal),
    },
  };
}

export async function loadGatewayPlugins(params: {
  cfg: OpenClawConfig;
  activationSourceConfig?: OpenClawConfig;
  autoEnabledReasons: Readonly<Record<string, string[]>>;
  workspaceDir?: string;
  coreGatewayHandlers?: Record<string, GatewayRequestHandler>;
  coreGatewayMethodNames?: readonly string[];
  hostServices?: PluginRegistryParams["hostServices"];
  baseMethods: string[];
  pluginIds?: string[];
  pluginLookUpTable?: PluginLookUpTable;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
  channelPluginLoadIntent?: ChannelPluginLoadIntent;
  suppressPluginInfoLogs?: boolean;
  startupTrace?: {
    detail: (name: string, metrics: ReadonlyArray<readonly [string, number | string]>) => void;
  };
  ambientEnvTriggers?: AmbientEnvTriggerPolicy;
  resolveGatewayContext?: GatewayContextResolver;
  loadIntent: "startup" | "replacement";
  previousRegistry?: import("../plugins/registry-types.js").PluginRegistry;
  replacePluginIds?: ReadonlySet<string>;
  pluginLifecycle?: {
    reason: string;
    pluginIds: readonly string[];
    expectedSourceDigests?: Readonly<Record<string, string>>;
  };
  loadModules?: boolean;
  stagedArtifacts?: PluginLoadOptions["stagedArtifacts"];
  moduleRecoveries?: ReadonlyMap<string, PluginRuntimeRecovery>;
  prepareRegistrationFailureCleanup?: PluginLoadOptions["prepareRegistrationFailureCleanup"];
  env?: NodeJS.ProcessEnv;
}) {
  const started = performance.now();
  const allowProcessHomeSessionCatalogs = allowsProcessHomeSessionScan();
  const resolvedConfig = params.cfg;
  const pluginIds = params.pluginIds ?? [
    ...(
      params.pluginLookUpTable ??
      loadPluginLookUpTable({
        config: resolvedConfig,
        activationSourceConfig: params.activationSourceConfig,
        workspaceDir: params.workspaceDir,
        env: params.env ?? process.env,
        ambientEnvTriggers: params.ambientEnvTriggers,
      })
    ).startup.pluginIds,
  ];
  const pluginIdsMs = performance.now() - started;
  const metadataSnapshot =
    params.pluginMetadataSnapshot ??
    getCurrentPluginMetadataSnapshot({
      config: params.cfg,
      workspaceDir: params.workspaceDir,
    });
  const loaderMetadata = metadataSnapshot ?? params.pluginLookUpTable;
  const logger = {
    ...pluginRuntimeLoaderLogger,
    ...(params.suppressPluginInfoLogs ? { info: () => undefined } : {}),
  };
  const loadContext: PluginRuntimeLoadContext = {
    rawConfig: params.cfg,
    config: resolvedConfig,
    activationSourceConfig: params.activationSourceConfig ?? params.cfg,
    autoEnabledReasons: params.autoEnabledReasons,
    workspaceDir: params.workspaceDir,
    env: params.env ?? process.env,
    environmentKey: captureEnvironmentKey(params.env),
    logger,
    preferBuiltPluginArtifacts: true,
    expectedSourceDigests: params.pluginLifecycle?.expectedSourceDigests,
    metadataSnapshot,
    ...(loaderMetadata
      ? {
          manifestRegistry: loaderMetadata.manifestRegistry,
          installRecords: extractPluginInstallRecordsFromInstalledPluginIndex(loaderMetadata.index),
        }
      : {}),
  };
  const beforeLoad = performance.now();
  const loaderStatsBefore = getPluginModuleLoaderStats();
  const gatewayRuntimeBindings = pluginIds.length
    ? createGatewayPluginRuntimeBindings(
        params.resolveGatewayContext,
        resolvePluginSubagentOverridePolicies(resolvedConfig),
      )
    : undefined;
  let pluginRegistry: Awaited<ReturnType<typeof loadOpenClawPluginsAsync>>;
  try {
    pluginRegistry = gatewayRuntimeBindings
      ? await loadOpenClawPluginsAsync({
          ...buildPluginRuntimeLoadOptions(loadContext),
          activate: false,
          runtimeSideEffects: true,
          cache: false,
          throwOnLoadError: params.loadIntent === "replacement",
          previousRegistry: params.previousRegistry,
          replacePluginIds: params.replacePluginIds ? [...params.replacePluginIds] : undefined,
          bundledCodeReloadPluginIds: resolveBundledCodeReloadPluginIds(params.pluginLifecycle),
          loadModules: params.loadModules,
          stagedArtifacts: params.stagedArtifacts,
          moduleRecoveries: params.moduleRecoveries,
          prepareRegistrationFailureCleanup: params.prepareRegistrationFailureCleanup,
          manifestRegistry:
            params.pluginLookUpTable?.manifestRegistry ?? loadContext.manifestRegistry,
          allowProcessHomeSessionCatalogs,
          onlyPluginIds: pluginIds,
          coreGatewayHandlers: params.coreGatewayHandlers,
          coreGatewayMethodNames: params.coreGatewayMethodNames,
          hostServices: params.hostServices,
          runtimeOptions: {
            allowGatewaySubagentBinding: true,
            ...gatewayRuntimeBindings.runtime,
          },
          channelPluginLoadIntent: params.channelPluginLoadIntent,
          startupTrace: params.startupTrace,
        })
      : createEmptyPluginRegistry();
    setPluginRuntimeLoadContext(pluginRegistry, loadContext);
  } catch (error) {
    gatewayRuntimeBindings?.retire();
    throw error;
  }
  const loadMs = performance.now() - beforeLoad;
  const loaderStatsAfter = getPluginModuleLoaderStats();
  const pluginMethods = Object.keys(pluginRegistry.gatewayHandlers);
  const gatewayMethods = uniqueStrings([...params.baseMethods, ...pluginMethods]);
  params.startupTrace?.detail("plugins.gateway-load", [
    ["pluginIdsMs", pluginIdsMs],
    ["loadMs", loadMs],
    ["pluginIds", String(pluginIds.length)],
    ["pluginCount", pluginIds.length],
    ["gatewayHandlers", String(pluginMethods.length)],
    ["gatewayHandlerCount", pluginMethods.length],
    ["loaderCallsCount", loaderStatsAfter.calls - loaderStatsBefore.calls],
    ["loaderNativeHitsCount", loaderStatsAfter.nativeHits - loaderStatsBefore.nativeHits],
    ["loaderNativeMissesCount", loaderStatsAfter.nativeMisses - loaderStatsBefore.nativeMisses],
    [
      "loaderSourceTransformForcedCount",
      loaderStatsAfter.sourceTransformForced - loaderStatsBefore.sourceTransformForced,
    ],
    [
      "loaderSourceTransformFallbacksCount",
      loaderStatsAfter.sourceTransformFallbacks - loaderStatsBefore.sourceTransformFallbacks,
    ],
    [
      "loaderTopSourceTransformTargets",
      loaderStatsAfter.topSourceTransformTargets
        .slice(0, 3)
        .map((entry) => `${entry.count}:${entry.target}`)
        .join(","),
    ],
  ]);
  return {
    pluginRegistry,
    gatewayMethods,
    retireGatewayRuntimeBindings: gatewayRuntimeBindings?.retire ?? (() => {}),
  };
}
