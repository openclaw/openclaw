import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { createChannelIngressDrain } from "../channels/message/ingress-drain.js";
import { createChannelIngressQueue } from "../channels/message/ingress-queue.js";
import { readRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { DecisionEvaluateOptions } from "../decisions/execution-types.js";
import {
  createPluginBlobStore,
  type OpenBlobStoreOptions,
} from "../plugin-state/plugin-blob-store.js";
import {
  createPluginStateKeyedStore,
  createPluginStateRuntimeStores,
  type OpenAsyncKeyedStoreOptions,
} from "../plugin-state/plugin-state-store.js";
import { createLazyRuntimeSurface } from "../shared/lazy-runtime.js";
import { createDeferredObjectProxy } from "./deferred-object-proxy.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { capturePluginStateOperationModuleSource } from "./plugin-state-operation-source.js";
import { PluginTrustRefusalError } from "./plugin-trust.js";
import {
  capturePluginLifecycleAuthority,
  getPluginRecordRegistry,
  getPluginRegistryResourceOwner,
  isPluginRecordActive,
  isPluginRegistryRetired,
} from "./registry-lifecycle.js";
import {
  createRegisteredChannelRuntimeResolver,
  createScopedPluginChannelRuntime,
} from "./registry-runtime-channel.js";
import { createPluginRuntimeFacades } from "./registry-runtime-facades.js";
import { runPluginForkedTurnAsOwner } from "./registry-runtime-forked-turn.js";
import { createPluginSystemRuntime } from "./registry-runtime-system.js";
import type { PluginRegistryState } from "./registry-state.js";
import type { PluginRecord, PluginRegistry } from "./registry-types.js";
import {
  ExpiredPluginRegistryScopeError,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimePluginScope,
  withPluginRuntimeRegistryScope,
} from "./runtime/gateway-request-scope.js";
import { withNativeSubagentRuntimeGuard } from "./runtime/native-subagent-context.js";
import type { PluginRuntime } from "./runtime/types.js";
import { normalizePluginToolContractNames } from "./tool-contracts.js";
import type { PluginRegistrationMode } from "./types.js";

function createRuntimeRegistryRelease(held: PluginRegistry[]) {
  return () => {
    held.length = 0;
  };
}

function createDeferredScopedNamespace<T extends object>(
  resolveTarget: () => T,
  onError: (error: unknown) => never,
): T {
  let touched = false;
  return createDeferredObjectProxy({
    resolve: () => {
      const target = resolveTarget();
      touched = true;
      return target;
    },
    isResolved: () => touched,
    onError,
  });
}

export function createPluginRuntimeResolver(state: PluginRegistryState) {
  const { registry, registryParams } = state;
  const pluginRuntimes = new WeakMap<PluginRecord, PluginRuntime>();

  const annotateRuntimeResolutionError = (
    record: PluginRecord,
    prop: PropertyKey,
    error: unknown,
  ): never => {
    if (
      error instanceof Error &&
      error.message.startsWith("Unable to resolve plugin runtime module") &&
      !error.message.includes("pluginRuntimeContext=")
    ) {
      const propName =
        typeof prop === "symbol" ? (prop.description ?? prop.toString()) : String(prop);
      error.message = [
        error.message,
        `pluginRuntimeContext=pluginId:${record.id}`,
        `property:${propName}`,
        ...(record.source ? [`source:${record.source}`] : []),
      ].join("; ");
    }
    throw error;
  };

  const readRuntimeProperty = (record: PluginRecord, prop: PropertyKey, receiver: unknown) => {
    try {
      return Reflect.get(registryParams.runtime, prop, receiver);
    } catch (error) {
      return annotateRuntimeResolutionError(record, prop, error);
    }
  };
  const channelRuntime = createRegisteredChannelRuntimeResolver(state, (record) =>
    readRuntimeProperty(record, "channel", registryParams.runtime),
  );

  const resolvePluginRuntime = (
    record: PluginRecord,
    registrationMode: PluginRegistrationMode = "full",
  ): PluginRuntime => {
    const pluginId = record.id;
    const cached = registrationMode === "full" ? pluginRuntimes.get(record) : undefined;
    if (cached) {
      return cached;
    }
    const currentRegistry = () => getPluginRecordRegistry(registry, record);
    const currentInvocationRegistry = (selectedRegistry?: PluginRegistry) => {
      let invocationView = selectedRegistry;
      if (invocationView === undefined) {
        try {
          invocationView = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
        } catch (error) {
          if (!(error instanceof ExpiredPluginRegistryScopeError)) {
            throw error;
          }
        }
      }
      return invocationView && !isPluginRegistryRetired(invocationView)
        ? invocationView
        : currentRegistry();
    };
    const currentDecisionRegistry = (candidate?: PluginRegistry) => {
      const owner = currentRegistry();
      const invocationView = currentInvocationRegistry(candidate);
      return invocationView.plugins.includes(record) &&
        getPluginRegistryResourceOwner(invocationView) === owner
        ? invocationView
        : owner;
    };
    const resolveDelegatedRuntime = (ownerPluginId: string) => {
      const owner = currentRegistry().plugins.find((entry) => entry.id === ownerPluginId);
      if (!owner) {
        throw new Error(`Plugin "${ownerPluginId}" runtime is no longer active.`);
      }
      return resolvePluginRuntime(owner);
    };
    const assertRuntimeCurrent = () => {
      if (
        !capturePluginLifecycleAuthority(currentRegistry(), record, {
          scopedRuntime: registryParams.activateGlobalSideEffects === false,
          registration: true,
          admittedRuntime: true,
        })?.()
      ) {
        throw new Error(`Plugin "${pluginId}" runtime is no longer active.`);
      }
    };
    const evaluateDecision = async <Evaluation, Outcome>(
      options: DecisionEvaluateOptions,
      run: (
        runtime: typeof import("../decisions/runtime.js"),
        registry: PluginRegistry,
        config: OpenClawConfig,
        isAdmissible: () => boolean,
      ) => Promise<Evaluation>,
      complete: (
        completion: typeof import("../decisions/completion.js"),
        result: Evaluation,
      ) => Outcome,
    ): Promise<Outcome> => {
      assertRuntimeCurrent();
      const capturedRegistry = currentDecisionRegistry();
      const [decisions, completion] = await Promise.all([
        import("../decisions/runtime.js"),
        import("../decisions/completion.js"),
      ]);
      assertRuntimeCurrent();
      const selectedRegistry = currentDecisionRegistry(capturedRegistry);
      const config = readRuntimeConfig();
      const result = await withPluginRuntimeRegistryScope(selectedRegistry, () =>
        run(decisions, selectedRegistry, config, () => {
          assertRuntimeCurrent();
          return true;
        }),
      );
      assertRuntimeCurrent();
      options.signal.throwIfAborted();
      return complete(completion, result);
    };
    const assertNativeRuntimeCurrent = () => {
      assertRuntimeCurrent();
      if (registrationMode !== "full") {
        throw new Error(`Plugin "${pluginId}" native subagents require full registration mode.`);
      }
    };
    const loadSessionOwnership = createLazyRuntimeSurface(
      () => import("./registry-runtime-session-ownership.js"),
      (module) =>
        module.createPluginSessionOwnership(state, pluginId, currentRegistry, assertRuntimeCurrent),
    );
    const runWithPluginScope = <T>(
      run: () => T,
      requireActive = true,
      selectedRegistry?: PluginRegistry,
    ): T => {
      if (requireActive) {
        assertRuntimeCurrent();
      }
      const scopedRegistry = selectedRegistry ?? currentRegistry();
      return withPluginRuntimePluginScope(
        {
          pluginId,
          pluginSource: record.source,
          pluginOrigin: record.origin,
          pluginTrustedOfficialInstall: record.trustedOfficialInstall,
        },
        () => {
          const result = run();
          if (!isPromiseLike(result)) {
            return result;
          }
          return Promise.resolve(result).finally(
            createRuntimeRegistryRelease([scopedRegistry]),
          ) as T; // SAFETY: Preserve the host operation's resolved value and rejection reason.
        },
        scopedRegistry,
      );
    };
    const invokeSelectedRuntime = <T>(run: () => T): T => {
      assertRuntimeCurrent();
      return runWithPluginScope(run, false, currentInvocationRegistry());
    };
    const runWithCurrentPluginScope = <T>(run: () => Promise<T>): Promise<T> =>
      runWithPluginScope(async () => {
        const result = await run();
        assertRuntimeCurrent();
        return result;
      });
    const facades = createPluginRuntimeFacades(invokeSelectedRuntime);
    let scopedChannelRuntime:
      | { source: PluginRuntime["channel"]; value: PluginRuntime["channel"] }
      | undefined;
    const deferredNamespacesBySource = new WeakMap<object, object>();
    const deferredChannelsBySource = new WeakMap<object, PluginRuntime["channel"]>();
    const annotatedNamespaces = new WeakMap<object, object>();
    const getDeferredNamespace = <TSource extends object, TScoped extends object>(
      prop: PropertyKey,
      source: TSource,
      buildScoped: (pinnedSource: TSource) => TScoped,
      cacheBySource = true,
    ): TScoped => {
      if (cacheBySource) {
        const existing = deferredNamespacesBySource.get(source);
        if (existing) {
          return existing as TScoped;
        }
      }
      let built: TScoped | undefined;
      const proxy = createDeferredScopedNamespace(
        () => (built ??= buildScoped(source)),
        (error) => annotateRuntimeResolutionError(record, prop, error),
      );
      if (cacheBySource) {
        deferredNamespacesBySource.set(source, proxy);
      }
      return proxy;
    };
    const runtimeHandler: ProxyHandler<PluginRuntime> = {
      get(_target, prop, receiver) {
        const getRuntimeProperty = () => readRuntimeProperty(record, prop, receiver);
        const getAnnotatedNamespace = () => {
          const raw = getRuntimeProperty();
          if (!raw || (typeof raw !== "object" && typeof raw !== "function")) {
            return raw;
          }
          const existing = annotatedNamespaces.get(raw);
          if (existing) {
            return existing;
          }
          const proxy = createDeferredScopedNamespace(
            () => raw,
            (error) => annotateRuntimeResolutionError(record, prop, error),
          );
          annotatedNamespaces.set(raw, proxy);
          return proxy;
        };
        if (prop === "capabilities") {
          const capabilities: PluginRuntime["capabilities"] = getRuntimeProperty();
          return record.contracts?.subagentProfiles?.length
            ? capabilities
            : capabilities?.filter((capability) => capability !== "native-subagent-profiles-v1");
        }
        if (prop === "state") {
          const baseState = getRuntimeProperty();
          return {
            ...baseState,
            openBlobStore: <TMetadata>(options: OpenBlobStoreOptions) => {
              return createPluginBlobStore<TMetadata>(pluginId, options);
            },
            ...createPluginStateRuntimeStores(pluginId, assertRuntimeCurrent, () =>
              capturePluginStateOperationModuleSource(
                getPluginInstance(record),
                assertRuntimeCurrent,
              ),
            ),
            openKeyedStore: <T>(options: OpenAsyncKeyedStoreOptions) => {
              if (options.retention === "retained") {
                assertRuntimeCurrent();
              }
              return createPluginStateKeyedStore<T>(
                record.id,
                options,
                assertRuntimeCurrent,
                capturePluginStateOperationModuleSource(
                  getPluginInstance(record),
                  assertRuntimeCurrent,
                ),
              );
            },
            openChannelIngressQueue: <TPayload, TMetadata = unknown, TCompletedMetadata = unknown>(
              options?: Omit<Parameters<typeof createChannelIngressQueue>[0], "channelId">,
            ) => {
              const stateDir = options?.stateDir ?? baseState.resolveStateDir();
              return createChannelIngressQueue<TPayload, TMetadata, TCompletedMetadata>(
                { ...options, channelId: pluginId, stateDir },
                assertRuntimeCurrent,
              );
            },
            openChannelIngressDrain: <TPayload, TMetadata = unknown, TCompletedMetadata = unknown>(
              options: Omit<
                Parameters<
                  typeof createChannelIngressDrain<TPayload, TMetadata, TCompletedMetadata>
                >[0],
                "queue"
              > & {
                queue?: ReturnType<
                  typeof createChannelIngressQueue<TPayload, TMetadata, TCompletedMetadata>
                >;
                accountId?: string;
                stateDir?: string;
              },
            ) => {
              const stateDir = options.stateDir ?? baseState.resolveStateDir();
              const queue =
                options.queue ??
                createChannelIngressQueue<TPayload, TMetadata, TCompletedMetadata>(
                  { channelId: pluginId, accountId: options.accountId, stateDir },
                  assertRuntimeCurrent,
                );
              const {
                queue: _queue,
                accountId: _accountId,
                stateDir: _stateDir,
                ...drainOptions
              } = options;
              return createChannelIngressDrain<TPayload, TMetadata, TCompletedMetadata>({
                ...drainOptions,
                queue,
              });
            },
          } satisfies PluginRuntime["state"];
        }
        if (prop === "config") {
          const config: PluginRuntime["config"] = getRuntimeProperty();
          const readCurrent = () => runWithPluginScope(() => config.current(), false);
          function current(options: { clone: true }): OpenClawConfig;
          function current(): ReturnType<typeof readCurrent>;
          function current(options?: { clone: true }) {
            return options
              ? runWithPluginScope(() => config.current(options), false)
              : readCurrent();
          }
          return {
            ...config,
            current,
            mutateConfigFile: (params) => runWithPluginScope(() => config.mutateConfigFile(params)),
            replaceConfigFile: (params) =>
              runWithPluginScope(() => config.replaceConfigFile(params)),
          } satisfies PluginRuntime["config"];
        }
        if (prop === "system") {
          return createPluginSystemRuntime({
            state,
            record,
            interactionOwner: channelRuntime.resolveInteractionOwner(record),
            system: getRuntimeProperty(),
            currentRegistry,
            assertRuntimeCurrent,
            runWithPluginScope,
          });
        }
        if (prop === "channel") {
          const rawChannel: PluginRuntime["channel"] = getRuntimeProperty();
          const existing = deferredChannelsBySource.get(rawChannel);
          if (existing) {
            return existing;
          }
          const proxy = createDeferredScopedNamespace(
            () => {
              const channel = channelRuntime.resolve(record);
              if (scopedChannelRuntime?.source === channel) {
                return scopedChannelRuntime.value;
              }
              const value = createScopedPluginChannelRuntime(
                channel,
                invokeSelectedRuntime,
                assertRuntimeCurrent,
              );
              scopedChannelRuntime = { source: channel, value };
              return value;
            },
            (error) => annotateRuntimeResolutionError(record, prop, error),
          );
          deferredChannelsBySource.set(rawChannel, proxy);
          return proxy;
        }
        if (prop === "decisions") {
          return {
            evaluate: (batch, options) =>
              evaluateDecision(
                options,
                (decisions, selectedRegistry, config, isAdmissible) =>
                  decisions.evaluateDecisionOperation(
                    batch,
                    options,
                    selectedRegistry,
                    config,
                    record.id,
                    isAdmissible,
                  ),
                (completion, evaluation) => completion.completeDecisionEvaluation(evaluation),
              ),
            evaluateV2: (batch, options) =>
              evaluateDecision(
                options,
                (decisions, selectedRegistry, config, isAdmissible) =>
                  decisions.evaluateDecisionV2Operation(
                    batch,
                    options,
                    selectedRegistry,
                    config,
                    record.id,
                    isAdmissible,
                  ),
                (completion, evaluation) => completion.completeDecisionEvaluation(evaluation),
              ),
          } satisfies PluginRuntime["decisions"];
        }
        if (prop === "llm") {
          const llm = getRuntimeProperty();
          return {
            acquireLocalService: (...args) =>
              runWithPluginScope(() => llm.acquireLocalService(...args)),
            complete: (params) => runWithPluginScope(() => llm.complete(params)),
          } satisfies PluginRuntime["llm"];
        }
        if (
          prop === "media" ||
          prop === "imageGeneration" ||
          prop === "videoGeneration" ||
          prop === "musicGeneration" ||
          prop === "webSearch" ||
          prop === "tts" ||
          prop === "mediaUnderstanding" ||
          prop === "modelAuth" ||
          prop === "modelConfig" ||
          prop === "sandbox"
        ) {
          return facades[prop](getAnnotatedNamespace());
        }
        if (prop === "gateway") {
          const rawGateway: PluginRuntime["gateway"] = getRuntimeProperty();
          return getDeferredNamespace(
            prop,
            rawGateway,
            (gateway) => {
              const withIdentity = gateway.withUserProfileIdentity;
              const resolveGitHubAccount = gateway.resolveGitHubAccount;
              return {
                isAvailable: () => runWithPluginScope(() => gateway.isAvailable(), false),
                request: async (method, params, options) => {
                  const { assertGatewaySessionRequestOwned } = await loadSessionOwnership();
                  return await runWithPluginScope(async () => {
                    await assertGatewaySessionRequestOwned(method, params);
                    return await gateway.request(method, params, options);
                  });
                },
                openPluginPanel: (params) =>
                  runWithCurrentPluginScope(() => gateway.openPluginPanel(params)),
                readSessionFacts: (params) =>
                  runWithCurrentPluginScope(() => gateway.readSessionFacts(params)),
                notifyPage: (params) => runWithCurrentPluginScope(() => gateway.notifyPage(params)),
                appendAgentMessage: (params) =>
                  runWithCurrentPluginScope(() => gateway.appendAgentMessage(params)),
                withSessionFacts: (select, run) =>
                  runWithCurrentPluginScope(() =>
                    gateway.withSessionFacts(select, (snapshot) => {
                      assertRuntimeCurrent();
                      return run(snapshot);
                    }),
                  ),
                subscribeSessionChanges: (listener) =>
                  runWithPluginScope(() =>
                    gateway.subscribeSessionChanges((event) =>
                      runWithPluginScope(() => listener(event)),
                    ),
                  ),
                withUserProfileIdentity: withIdentity
                  ? async (params, run) =>
                      await runWithCurrentPluginScope(() =>
                        withIdentity(params, async (assertIdentityCurrent) => {
                          const assertCurrent = () => {
                            assertRuntimeCurrent();
                            assertIdentityCurrent();
                          };
                          assertCurrent();
                          return await run(assertCurrent);
                        }),
                      )
                  : undefined,
                resolveGitHubAccount: resolveGitHubAccount
                  ? (params) => runWithCurrentPluginScope(() => resolveGitHubAccount(params))
                  : undefined,
              } satisfies PluginRuntime["gateway"];
            },
            false,
          );
        }
        if (prop === "hooks") {
          const hooks: PluginRuntime["hooks"] = getAnnotatedNamespace();
          return {
            dispatchHookAgentTurn: async (params) => {
              if (record.origin !== "bundled" && record.trustedOfficialInstall !== true) {
                throw new PluginTrustRefusalError({
                  pluginId,
                  source: record.source,
                  origin: record.origin,
                  trust: record.trust,
                });
              }
              return await runWithPluginScope(() => hooks.dispatchHookAgentTurn(params));
            },
          } satisfies PluginRuntime["hooks"];
        }
        if (prop === "nodes") {
          const nodes: PluginRuntime["nodes"] = getAnnotatedNamespace();
          return {
            list: (params) => runWithPluginScope(() => nodes.list(params)),
            invoke: (params) => runWithPluginScope(() => nodes.invoke(params)),
            openDuplex: (params) => runWithPluginScope(() => nodes.openDuplex(params)),
          } satisfies PluginRuntime["nodes"];
        }
        if (prop === "agent") {
          const rawAgent: PluginRuntime["agent"] = getRuntimeProperty();
          return getDeferredNamespace(prop, rawAgent, (agent) => {
            const session = agent.session;
            const scopedSession = {
              resolveStorePath: session.resolveStorePath,
              getSessionEntry: session.getSessionEntry,
              getSessionEntryAsync: (params) =>
                runWithCurrentPluginScope(() => session.getSessionEntryAsync(params)),
              getSessionEntryByIdAsync: (params) =>
                runWithCurrentPluginScope(() => session.getSessionEntryByIdAsync(params)),
              listSessionEntries: session.listSessionEntries,
              listSessionEntriesAsync: (params) =>
                runWithCurrentPluginScope(() => session.listSessionEntriesAsync(params)),
              listSessionEntriesByKeyAsync: (params) =>
                runWithCurrentPluginScope(() => session.listSessionEntriesByKeyAsync(params)),
              withSessionEntriesAsync: (params, consume) =>
                runWithCurrentPluginScope(() =>
                  session.withSessionEntriesAsync(params, (entries) => {
                    assertRuntimeCurrent();
                    return consume(entries);
                  }),
                ),
              createSessionEntryListReader: (params) =>
                runWithPluginScope(async () => {
                  const read = await session.createSessionEntryListReader(params);
                  assertRuntimeCurrent();
                  return async () =>
                    await runWithPluginScope(async () => {
                      const result = await read();
                      assertRuntimeCurrent();
                      return {
                        entries: result.entries,
                        assertCurrent: () => {
                          assertRuntimeCurrent();
                          result.assertCurrent();
                        },
                      };
                    });
                }),
              createSessionEntry: async (params) => {
                const { createSessionEntry } = await loadSessionOwnership();
                return await runWithPluginScope(() => createSessionEntry(session, params));
              },
              prepareSessionEntryPatch: async (params) => {
                const { prepareSessionEntryPatch } = await loadSessionOwnership();
                return await runWithPluginScope(() =>
                  prepareSessionEntryPatch(session, params, assertRuntimeCurrent),
                );
              },
              patchSessionEntry: async (params) => {
                const { patchSessionEntry } = await loadSessionOwnership();
                return await runWithPluginScope(() =>
                  patchSessionEntry(session, params, assertRuntimeCurrent),
                );
              },
              upsertSessionEntry: async (params) => {
                const { upsertSessionEntry } = await loadSessionOwnership();
                return await runWithPluginScope(() =>
                  upsertSessionEntry(session, params, assertRuntimeCurrent),
                );
              },
              runWithWorkAdmission: async (params, run) => {
                const { resolveStoredSessionExecutionOwner } = await loadSessionOwnership();
                return await runWithPluginScope(async () => {
                  const resolveCurrentExecutionOwner = () =>
                    resolveStoredSessionExecutionOwner({
                      sessionKey: params.sessionKey,
                      storePath: params.storePath,
                    });
                  const ownerPluginId = await resolveCurrentExecutionOwner();
                  const admissionSession = ownerPluginId
                    ? resolveDelegatedRuntime(ownerPluginId).agent.session
                    : session;
                  return await admissionSession.runWithWorkAdmission(params, async (signal) => {
                    if ((await resolveCurrentExecutionOwner()) !== ownerPluginId) {
                      throw new Error(
                        `Session "${params.sessionKey}" changed execution ownership while starting work.`,
                      );
                    }
                    return await runWithPluginScope(() => run(signal));
                  });
                });
              },
              updateSessionStoreEntry: async (params) => {
                const { prepareSessionStoreUpdate } = await loadSessionOwnership();
                return await runWithPluginScope(async () => {
                  const update = await prepareSessionStoreUpdate(params, assertRuntimeCurrent);
                  return await session.updateSessionStoreEntry({ ...params, update });
                });
              },
            } satisfies PluginRuntime["agent"]["session"];
            const runEmbeddedAgent: PluginRuntime["agent"]["runEmbeddedAgent"] = async (params) => {
              const runParams = { ...params };
              const { prepareRunSessionExecution } = await loadSessionOwnership();
              return await runWithPluginScope(async () => {
                const { ownerPluginId, agentHarnessRuntimeOverride } =
                  await prepareRunSessionExecution(runParams);
                if (agentHarnessRuntimeOverride !== undefined) {
                  runParams.agentHarnessRuntimeOverride = agentHarnessRuntimeOverride;
                }
                if (ownerPluginId) {
                  return await resolveDelegatedRuntime(ownerPluginId).agent.runEmbeddedAgent(
                    runParams,
                  );
                }
                return await agent.runEmbeddedAgent(runParams);
              });
            };
            const runCommandFromIngress: PluginRuntime["agent"]["runCommandFromIngress"] = async (
              params,
              commandRuntime,
            ) => {
              const { senderIsOwner, messageChannel, toolBindings, ...remainingParams } = params;
              const claimsBridgeOwner = messageChannel === undefined && senderIsOwner === true;
              const ingressParams = {
                ...remainingParams,
                senderIsOwner: senderIsOwner === true,
                messageChannel,
                toolBindings,
              };
              const declaredTools = normalizePluginToolContractNames(record.contracts);
              const foreignBinding = Object.keys(toolBindings ?? {}).find(
                (name) => !declaredTools.includes(name),
              );
              if (foreignBinding !== undefined) {
                throw new Error(
                  `Plugin "${pluginId}" cannot bind tool "${foreignBinding}" it does not declare.`,
                );
              }
              if (
                claimsBridgeOwner &&
                record.origin !== "bundled" &&
                record.trustedOfficialInstall !== true
              ) {
                throw new Error(`Plugin "${pluginId}" cannot admit authenticated owner authority.`);
              }
              if (
                currentRegistry().plugins.find((entry) => entry.id === pluginId) !== record ||
                !isPluginRecordActive(registry, record) ||
                (messageChannel !== undefined &&
                  !currentRegistry().channels.some(
                    (channel) =>
                      channel.pluginId === pluginId && channel.plugin.id === messageChannel,
                  ))
              ) {
                throw new Error(
                  `Plugin "${pluginId}" cannot run turns for channel "${messageChannel ?? "unknown"}": it is not the active plugin registered for that channel.`,
                );
              }
              return await runWithPluginScope(() =>
                agent.runCommandFromIngress(ingressParams, commandRuntime),
              );
            };
            const scopedAgent = Object.create(
              Object.getPrototypeOf(agent),
              Object.getOwnPropertyDescriptors(agent),
              // SAFETY: cloning the prototype and every own descriptor preserves the complete agent surface.
            ) as PluginRuntime["agent"];
            const overrides = {
              resolveThinkingDefault: (
                params: Parameters<typeof agent.resolveThinkingDefault>[0],
              ) => invokeSelectedRuntime(() => agent.resolveThinkingDefault(params)),
              resolveCliBackendDispatchEligibility: (
                params: Parameters<typeof agent.resolveCliBackendDispatchEligibility>[0],
              ) => invokeSelectedRuntime(() => agent.resolveCliBackendDispatchEligibility(params)),
              resolveCliBackendDispatchEligibilityAsync: (
                params: Parameters<typeof agent.resolveCliBackendDispatchEligibilityAsync>[0],
              ) =>
                invokeSelectedRuntime(() =>
                  agent.resolveCliBackendDispatchEligibilityAsync(params),
                ),
              resolveSessionCatalogCreateTarget: (
                params: Parameters<typeof agent.resolveSessionCatalogCreateTarget>[0],
              ) => invokeSelectedRuntime(() => agent.resolveSessionCatalogCreateTarget(params)),
              resolveThinkingPolicy: (params: Parameters<typeof agent.resolveThinkingPolicy>[0]) =>
                invokeSelectedRuntime(() => agent.resolveThinkingPolicy(params)),
              explainToolAvailability: (
                params: Parameters<typeof agent.explainToolAvailability>[0],
              ) => invokeSelectedRuntime(() => agent.explainToolAvailability(params)),
              runCommandFromIngress,
              runEmbeddedAgent,
              session: scopedSession,
            } satisfies Partial<PluginRuntime["agent"]>;
            Object.defineProperties(
              scopedAgent,
              Object.fromEntries(
                Object.entries(overrides).map(([key, value]) => [
                  key,
                  { configurable: true, enumerable: true, value },
                ]),
              ),
            );
            return scopedAgent;
          });
        }
        if (prop === "events" || prop === "logging" || prop === "worktrees" || prop === "skills") {
          return getAnnotatedNamespace();
        }
        if (prop !== "subagent") {
          return getRuntimeProperty();
        }
        const rawSubagent: PluginRuntime["subagent"] = getRuntimeProperty();
        return getDeferredNamespace(
          prop,
          rawSubagent,
          (subagent) => {
            const getCurrentExecution = subagent.getCurrentExecution?.bind(subagent);
            const native = subagent.native;
            const list = native?.list;
            const runNative = <T>(run: () => T): T =>
              runWithPluginScope(() =>
                withNativeSubagentRuntimeGuard(
                  { pluginId, assertCurrent: assertNativeRuntimeCurrent },
                  run,
                ),
              );
            return {
              ...(native
                ? {
                    native: {
                      spawn: (params) => runNative(() => native.spawn(params)),
                      collect: (params) => runNative(() => native.collect(params)),
                      ...(list ? { list: (params) => runNative(() => list(params)) } : {}),
                    },
                  }
                : {}),
              complete: (params) => runWithPluginScope(() => subagent.complete(params)),
              forkSession: (params) => runWithPluginScope(() => subagent.forkSession(params)),
              runForkedTurn: (params) =>
                runPluginForkedTurnAsOwner(params, {
                  registry: currentRegistry(),
                  record,
                  scopedRuntime: registryParams.activateGlobalSideEffects === false,
                  runWithPluginScope,
                  subagent,
                }),
              run: async (params) => {
                const { assertSessionIdentitiesOwned } = await loadSessionOwnership();
                return await runWithPluginScope(async () => {
                  await assertSessionIdentitiesOwned({
                    action: "run",
                    sessionKeys: [params.sessionKey],
                  });
                  return await subagent.run(params);
                });
              },
              ...(getCurrentExecution
                ? {
                    getCurrentExecution: (params) =>
                      runWithPluginScope(() => getCurrentExecution(params)),
                  }
                : {}),
              waitForRun: (params) => runWithPluginScope(() => subagent.waitForRun(params)),
              getSessionMessages: (params) =>
                runWithPluginScope(() => subagent.getSessionMessages(params)),
              deleteSession: async (params) => {
                const { assertStoredSessionEntryOwned } = await loadSessionOwnership();
                return await runWithPluginScope(async () => {
                  await assertStoredSessionEntryOwned({
                    action: "delete",
                    sessionKey: params.sessionKey,
                  });
                  await subagent.deleteSession(params);
                });
              },
            } satisfies PluginRuntime["subagent"];
          },
          false,
        );
      },
    };
    const runtime = new Proxy(registryParams.runtime, {
      get(target, prop, receiver) {
        try {
          return runtimeHandler.get!(target, prop, receiver);
        } catch (error) {
          return annotateRuntimeResolutionError(record, prop, error);
        }
      },
    });
    if (registrationMode === "full") {
      pluginRuntimes.set(record, runtime);
    }
    return runtime;
  };

  return {
    resolvePluginRuntime,
    resolveRegisteredChannelRuntime: channelRuntime.resolve,
    revokePluginRuntimeRecord: channelRuntime.revoke,
  };
}
