import fs from "node:fs/promises";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { isEmbeddedStandaloneModule } from "../../cli-invocation.mjs";
import type { ChannelRuntimeContextRegistry } from "../channels/plugins/channel-runtime-surface.types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { toSafeImportPath } from "../shared/import-specifier.js";
import { VERSION } from "../version.js";
import { runPluginRegistration } from "./api-lifecycle.js";
import { createDeferredObjectProxy } from "./deferred-object-proxy.js";
import type { PluginLoadOptions } from "./loader-types.js";
import { tryNativeRequireModule } from "./native-module-require.js";
import { getPluginCache, withPluginCache } from "./plugin-cache.js";
import { PluginInventoryRetiredError } from "./plugin-instance-error.js";
import {
  bindPluginInstanceModuleLoader,
  hasRetainedNativeEsmArtifact,
} from "./plugin-instance-module-loader.js";
import { getPluginInstance, getPluginValueInstance } from "./plugin-instance-scope.js";
import { PluginInstance } from "./plugin-instance.js";
import { withProfile } from "./plugin-load-profile.js";
import { getCachedPluginModuleLoader } from "./plugin-module-loader-cache.js";
import { nativeAdmissionStateFor } from "./plugin-native-admission-state.js";
import type { BundledPluginRuntimeIdentity } from "./plugin-runtime-artifact-fingerprint.js";
import { installOpenClawPluginSdkNativeResolver } from "./plugin-sdk-native-resolver.js";
import { captureBundledEntryIdentityAsync } from "./plugin-shared-module-loader.js";
import { resolveBundledPluginStateOperationCaptureAsync } from "./plugin-state-operation-module-loader.js";
import {
  getPluginRegistryInspectionResources,
  type PluginRegistryInspectionResources,
} from "./registry-inspection-resources.js";
import {
  getPluginRegistryGatewayOwner,
  getPluginRegistryResourceOwner,
  isPluginRegistryRetired,
} from "./registry-lifecycle.js";
import { getPluginRegistryRuntime } from "./registry-runtime-binding.js";
import type { PluginRecord, PluginRegistry } from "./registry-types.js";
import { withPluginRegistrationContext } from "./runtime.js";
import { prepareGatewayContextBindingOwner } from "./runtime/gateway-context-binding-owner.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
} from "./runtime/gateway-request-scope.js";
import { createRuntimeBase } from "./runtime/runtime-base.js";
import type {
  CreatePluginRuntimeOptions,
  PluginRuntimeFactory,
  PluginRuntime,
} from "./runtime/types.js";
import {
  type PluginRuntimeModuleResolution,
  type PluginSdkResolutionPreference,
  preparePluginLoaderAliases,
  resolvePluginRuntimeModulePathWithDiagnostics,
} from "./sdk-alias.js";
import type { OpenClawPluginDefinition } from "./types.js";

const LAZY_RUNTIME_NAMESPACE_PROPERTIES = {
  decisions: true,
  gateway: true,
  agent: true,
  subagent: true,
  media: true,
  mediaUnderstanding: true,
  tts: true,
  channel: true,
  events: true,
  logging: true,
  modelAuth: true,
  imageGeneration: true,
  videoGeneration: true,
  musicGeneration: true,
  hooks: true,
  nodes: true,
  sandbox: true,
  worktrees: true,
  webSearch: true,
  modelConfig: true,
  skills: true,
} satisfies Record<
  Exclude<keyof PluginRuntime, "version" | "capabilities" | "config" | "llm" | "state" | "system">,
  true
>;

type LazyRuntimeNamespaceKey = keyof typeof LAZY_RUNTIME_NAMESPACE_PROPERTIES;

function isLazyRuntimeNamespaceKey(prop: PropertyKey): prop is LazyRuntimeNamespaceKey {
  return Object.hasOwn(LAZY_RUNTIME_NAMESPACE_PROPERTIES, prop);
}

const LAZY_RUNTIME_PROPERTIES = {
  version: true,
  capabilities: true,
  config: true,
  llm: true,
  state: true,
  system: true,
  ...LAZY_RUNTIME_NAMESPACE_PROPERTIES,
} satisfies Record<keyof PluginRuntime, true>;

export function runPluginRegisterSyncInRegistry(
  register: NonNullable<OpenClawPluginDefinition["register"]>,
  api: Parameters<NonNullable<OpenClawPluginDefinition["register"]>>[0],
  registry: PluginRegistry,
  pluginId: string,
): void {
  const owner = getPluginValueInstance(api);
  const run = () =>
    withPluginRegistrationContext(
      registry,
      pluginId,
      () => {
        const inspection = getPluginRegistryInspectionResources(registry);
        const registerPlugin = () =>
          runPluginRegistration(register, api, "reject", (pending) => {
            inspection?.trackRegistration(pending);
          });
        if (inspection) {
          inspection.runRegistration(
            pluginId,
            registerPlugin,
            owner ? (cleanup) => owner.runCleanup(cleanup) : undefined,
          );
        } else {
          registerPlugin();
        }
      },
      {
        registerMemoryCapability: api.registerMemoryCapability,
        instance: owner,
      },
    );
  if (owner) {
    owner.run(run);
    owner.toolRegistrationComplete ||=
      api.registrationMode === "full" || api.registrationMode === "tool-discovery";
  } else {
    run();
  }
}

export function createDeferredGatewaySubagentRuntime(
  runtime: PluginRuntime,
): PluginRuntime["subagent"] {
  const subagent: PluginRuntime["subagent"] = {
    get native() {
      return runtime.subagent.native;
    },
    complete: (...args) => runtime.subagent.complete(...args),
    forkSession: (...args) => runtime.subagent.forkSession(...args),
    runForkedTurn: (params) => runtime.subagent.runForkedTurn(params),
    run: (...args) => runtime.subagent.run(...args),
    get getCurrentExecution() {
      const owner = runtime.subagent;
      return owner.getCurrentExecution?.bind(owner);
    },
    waitForRun: (...args) => runtime.subagent.waitForRun(...args),
    getSessionMessages: (...args) => runtime.subagent.getSessionMessages(...args),
    deleteSession: (...args) => runtime.subagent.deleteSession(...args),
  };
  bindGatewayContextResolver(subagent, getGatewayContextResolver(runtime));
  return subagent;
}

export function createDeferredGatewayNodesRuntime(runtime: PluginRuntime): PluginRuntime["nodes"] {
  return {
    list: (...args) => runtime.nodes.list(...args),
    invoke: (...args) => runtime.nodes.invoke(...args),
    openDuplex: (...args) => runtime.nodes.openDuplex(...args),
  };
}

function resolveChannelRuntimeContextDonors(params: {
  donorRegistry: PluginRegistry;
  channelId: string;
  selfRuntime: PluginRuntime | undefined;
}): ChannelRuntimeContextRegistry[] | undefined {
  const gatewayOwner = getPluginRegistryGatewayOwner(params.donorRegistry);
  const liveRegistry = gatewayOwner ? gatewayOwner.current() : params.donorRegistry;
  if (!liveRegistry || isPluginRegistryRetired(liveRegistry)) {
    return undefined;
  }
  const ownerRegistry = getPluginRegistryResourceOwner(liveRegistry);
  const donors: ChannelRuntimeContextRegistry[] = [];
  const channelEntry = ownerRegistry.channels.find((entry) => entry.plugin.id === params.channelId);
  if (channelEntry?.resolveChannelRuntime) {
    try {
      const channelContexts = channelEntry.resolveChannelRuntime()?.runtimeContexts;
      if (channelContexts) {
        donors.push(channelContexts);
      }
    } catch {}
  }
  const registryRuntime = getPluginRegistryRuntime(ownerRegistry);
  if (registryRuntime && registryRuntime !== params.selfRuntime) {
    try {
      const registryContexts = registryRuntime.channel.runtimeContexts;
      if (registryContexts && !donors.includes(registryContexts)) {
        donors.push(registryContexts);
      }
    } catch {}
  }
  return donors.length > 0 ? donors : undefined;
}

export function createBorrowedGatewayRuntimeOptions(params: {
  borrowedGatewayRuntime?: PluginRuntime;
  borrowedChannelRuntimeContextsRegistry?: PluginRegistry;
  getSelfRuntime: () => PluginRuntime | undefined;
  runtimeOptions?: CreatePluginRuntimeOptions;
  defaultModelAuth: PluginRuntime["modelAuth"];
  defaultModelConfig: PluginRuntime["modelConfig"];
}): CreatePluginRuntimeOptions {
  const subagent = params.borrowedGatewayRuntime
    ? createDeferredGatewaySubagentRuntime(params.borrowedGatewayRuntime)
    : undefined;
  const nodes = params.borrowedGatewayRuntime
    ? createDeferredGatewayNodesRuntime(params.borrowedGatewayRuntime)
    : undefined;
  const donorRegistry = params.borrowedChannelRuntimeContextsRegistry;
  const channelRuntimeContextsDonor = donorRegistry
    ? (key: { channelId: string }) =>
        resolveChannelRuntimeContextDonors({
          donorRegistry,
          channelId: key.channelId,
          selfRuntime: params.getSelfRuntime(),
        })
    : undefined;
  return {
    ...params.runtimeOptions,
    modelAuth: params.runtimeOptions?.modelAuth ?? { ...params.defaultModelAuth },
    modelConfig: params.runtimeOptions?.modelConfig ?? { ...params.defaultModelConfig },
    subagent: params.runtimeOptions?.subagent ?? subagent,
    nodes: params.runtimeOptions?.nodes ?? nodes,
    channelRuntimeContextsDonor:
      params.runtimeOptions?.channelRuntimeContextsDonor ?? channelRuntimeContextsDonor,
  };
}

async function prepareBundledIdentity(
  pluginId: string,
  rootDir: string,
): Promise<BundledPluginRuntimeIdentity> {
  try {
    const { runFsSafeFilesystemTask } = await import("../infra/fs-safe-filesystem-worker.js");
    const reply = await runFsSafeFilesystemTask({
      type: "bundled-plugin-identity",
      pluginId,
      rootDir,
      nativeMode: getFsSafeNativeConfig().mode,
    });
    if (reply.type === "failed") {
      throw new Error(reply.message);
    }
    return reply.identity;
  } catch (error) {
    const root = await fs.realpath(rootDir).catch(() => path.resolve(rootDir));
    return { root, warning: formatErrorMessage(error) };
  }
}

export function createPluginModuleLoader(options: {
  devSourceRoot?: string | null;
  pluginSdkResolution?: PluginSdkResolutionPreference;
  tryNative?: boolean;
  loaderFilename?: string;
  installNativeSdkResolver?: boolean;
  expectedSourceDigests?: Readonly<Record<string, string>>;
  bundledCodeReloadPluginIds?: readonly string[];
  stagedArtifacts?: PluginLoadOptions["stagedArtifacts"];
}) {
  const cache = getPluginCache();
  const captured = {
    ...options,
    expectedSourceDigests: options.expectedSourceDigests
      ? { ...options.expectedSourceDigests }
      : undefined,
  };
  const createLoaderForModule = (modulePath: string) => {
    if (captured.installNativeSdkResolver !== false && captured.tryNative !== false) {
      installOpenClawPluginSdkNativeResolver({
        argv1: process.argv[1],
        moduleUrl: import.meta.url,
        pluginModulePath: modulePath,
        devSourceRoot: captured.devSourceRoot,
        pluginSdkResolution: captured.pluginSdkResolution,
      });
    }
    return getCachedPluginModuleLoader({
      modulePath,
      importerUrl: import.meta.url,
      loaderFilename: captured.loaderFilename ?? modulePath,
      devSourceRoot: captured.devSourceRoot,
      pluginSdkResolution: captured.pluginSdkResolution,
      ...(captured.tryNative !== undefined ? { tryNative: captured.tryNative } : {}),
    });
  };
  type Owner = {
    preparationClosed?: boolean;
    record: PluginRecord;
    rootDir: string;
    registry: PluginRegistry;
    standalone?: boolean;
    immutableInstallIdentity?: string;
  };
  const inspection = (owner: Owner) =>
    getPluginRegistryInspectionResources(owner.registry) === undefined
      ? {}
      : {
          inspectionSourceIdentity: owner.immutableInstallIdentity,
          inspectionRetention: nativeAdmissionStateFor(cache).inspectionNativeEsm,
        };
  const reloadsBundledCode = (owner: Owner) =>
    owner.record.origin === "bundled" &&
    captured.bundledCodeReloadPluginIds?.includes(owner.record.id) === true;
  const binding = (
    modulePath: string,
    owner: Owner,
    instance: Parameters<typeof bindPluginInstanceModuleLoader>[0]["instance"],
  ) => ({
    instance,
    origin: owner.record.origin,
    source: modulePath,
    rootDir: owner.rootDir,
    standalone: owner.standalone,
    reloadBundledCode: reloadsBundledCode(owner),
    expectedSourceDigest: captured.expectedSourceDigests?.[owner.record.id],
    ...inspection(owner),
    devSourceRoot: captured.devSourceRoot,
    pluginSdkResolution: captured.pluginSdkResolution,
    createHostModuleLoader: () => createLoaderForModule(modulePath),
  });
  const assertExpectedDigest = (owner: Owner, digest: string | undefined) => {
    const expected = captured.expectedSourceDigests?.[owner.record.id];
    if (expected !== undefined && digest !== expected) {
      throw new Error(`Plugin ${owner.record.id} source changed; inspect it before reloading.`);
    }
  };
  const load = (modulePath: string, owner?: Owner): unknown =>
    withPluginCache(cache, () => {
      if (!owner) {
        return createLoaderForModule(modulePath)(toSafeImportPath(modulePath));
      }
      let instance = getPluginInstance(owner.record);
      if (!instance) {
        instance = new PluginInstance(owner.record.id, owner);
        bindPluginInstanceModuleLoader(binding(modulePath, owner, instance));
      }
      assertExpectedDigest(owner, instance.sourceDigest);
      return instance.loadModule(modulePath);
    });
  return Object.assign(load, {
    async prepare(modulePath: string, owner: Owner): Promise<boolean> {
      const retained = () =>
        hasRetainedNativeEsmArtifact({
          origin: owner.record.origin,
          source: modulePath,
          ...inspection(owner),
          devSourceRoot: captured.devSourceRoot,
          pluginSdkResolution: captured.pluginSdkResolution,
          registry: owner.registry,
        });
      if (
        !isMainThread ||
        owner.preparationClosed ||
        getPluginInstance(owner.record) ||
        retained()
      ) {
        return false;
      }
      return await withPluginCache(cache, async () => {
        const bundledCodeReload = reloadsBundledCode(owner);
        const sharedBundled = owner.record.origin === "bundled" && !bundledCodeReload;
        const staged = captured.stagedArtifacts;
        if (staged?.capturing && sharedBundled) {
          return false;
        }
        const capture = sharedBundled
          ? await resolveBundledPluginStateOperationCaptureAsync({
              rootDir: owner.rootDir,
              source: modulePath,
            })
          : {
              rootDir: owner.rootDir,
              source: modulePath,
              standalone: owner.standalone,
              bundledReload: bundledCodeReload,
            };
        const preparedBundledIdentity = sharedBundled
          ? capture
            ? await prepareBundledIdentity(owner.record.id, owner.rootDir)
            : await captureBundledEntryIdentityAsync(owner.rootDir, modulePath)
          : undefined;
        const input = capture && {
          ...capture,
          hostRoot:
            preparePluginLoaderAliases({
              modulePath,
              moduleUrl: import.meta.url,
              devSourceRoot: captured.devSourceRoot,
              pluginSdkResolution: captured.pluginSdkResolution,
            }).packageRoot ?? undefined,
        };
        const stageKey = JSON.stringify([owner.record.id, input]);
        const preparedArtifact = input
          ? (staged?.entries.get(stageKey) ??
            (await (
              await import("./plugin-generation-worker.js")
            ).preparePluginGenerationArtifact(input)))
          : undefined;
        staged?.entries.delete(stageKey);
        try {
          if (cache.retirement || isPluginRegistryRetired(owner.registry)) {
            throw new PluginInventoryRetiredError();
          }
          if (staged?.capturing && preparedArtifact) {
            assertExpectedDigest(owner, preparedArtifact.artifact.sourceDigest);
            staged.entries.set(stageKey, preparedArtifact);
            return true;
          }
          if (!owner.preparationClosed && !getPluginInstance(owner.record) && !retained()) {
            const instance = new PluginInstance(owner.record.id, owner);
            instance.run(() =>
              bindPluginInstanceModuleLoader({
                ...binding(modulePath, owner, instance),
                preparedArtifact,
                preparedBundledIdentity,
                stateOperations:
                  sharedBundled && !capture && !isEmbeddedStandaloneModule(modulePath)
                    ? false
                    : undefined,
              }),
            );
            return false;
          }
        } catch (error) {
          await preparedArtifact?.artifact.disposeAsync();
          throw error;
        }
        await preparedArtifact?.artifact.disposeAsync();
        return false;
      });
    },
  });
}

function formatPluginRuntimeModuleResolutionError(params: {
  resolution: PluginRuntimeModuleResolution;
  pluginSdkResolution?: PluginSdkResolutionPreference;
}): string {
  const { resolution } = params;
  const candidates = resolution.candidates.length > 0 ? resolution.candidates.join(", ") : "<none>";
  return [
    "Unable to resolve plugin runtime module",
    `loader=${resolution.modulePath ?? "<unresolved>"}`,
    `packageRoot=${resolution.packageRoot ?? "<none>"}`,
    `pluginSdkResolution=${params.pluginSdkResolution ?? "auto"}`,
    `candidates=${candidates}`,
    ...(resolution.error ? [`resolverError=${resolution.error}`] : []),
  ].join("; ");
}

export function createLazyPluginRuntime(params: {
  devSourceRoot?: string | null;
  pluginSdkResolution?: PluginSdkResolutionPreference;
  runtimeOptions?: CreatePluginRuntimeOptions;
  inspectionResources?: PluginRegistryInspectionResources;
}): PluginRuntime {
  const cache = params.inspectionResources ? new WeakRef(getPluginCache()) : getPluginCache();
  type RuntimeModule = {
    createPluginRuntime?: PluginRuntimeFactory;
    enqueueSessionEventForHost?: Parameters<typeof createRuntimeBase>[0];
  };
  const resolveRuntimeModule = (): RuntimeModule => {
    const resolution = resolvePluginRuntimeModulePathWithDiagnostics({
      devSourceRoot: params.devSourceRoot,
      pluginSdkResolution: params.pluginSdkResolution,
    });
    if (!resolution.resolvedPath) {
      throw new Error(
        formatPluginRuntimeModuleResolutionError({
          resolution,
          pluginSdkResolution: params.pluginSdkResolution,
        }),
      );
    }
    const resolvedPath = resolution.resolvedPath;
    return withProfile({ source: resolvedPath }, "runtime-module", () => {
      const native = tryNativeRequireModule(resolvedPath, {
        aliasMap: preparePluginLoaderAliases({
          modulePath: resolvedPath,
          moduleUrl: import.meta.url,
          devSourceRoot: params.devSourceRoot,
          pluginSdkResolution: params.pluginSdkResolution,
        }).resolveAlias,
      });
      if (!native.ok) {
        throw new Error(
          `Unable to load host plugin runtime natively: ${resolvedPath}. Use a supported native TypeScript loader for a source host, or rebuild the host runtime.`,
        );
      }
      return native.moduleExport as RuntimeModule;
    });
  };

  let enqueueSessionEventForHost: RuntimeModule["enqueueSessionEventForHost"];
  const base = createRuntimeBase((...args) => {
    if (!enqueueSessionEventForHost) {
      const owner = cache instanceof WeakRef ? cache.deref() : cache;
      if (!owner) {
        throw new PluginInventoryRetiredError();
      }
      const runtime = withPluginCache(owner, resolveRuntimeModule);
      if (typeof runtime.enqueueSessionEventForHost !== "function") {
        throw new Error("Plugin runtime module missing enqueueSessionEventForHost export");
      }
      enqueueSessionEventForHost = runtime.enqueueSessionEventForHost;
    }
    return enqueueSessionEventForHost(...args);
  });
  let resolvedRuntime: PluginRuntime | null = null;
  const resolveRuntime = (): PluginRuntime => {
    if (resolvedRuntime) {
      return resolvedRuntime;
    }
    const owner = cache instanceof WeakRef ? cache.deref() : cache;
    if (!owner) {
      throw new PluginInventoryRetiredError();
    }
    resolvedRuntime = withPluginCache(owner, () => {
      const { createPluginRuntime } = resolveRuntimeModule();
      if (typeof createPluginRuntime !== "function") {
        throw new Error("Plugin runtime module missing createPluginRuntime export");
      }
      return createPluginRuntime(params.runtimeOptions, base);
    });
    return resolvedRuntime;
  };
  const lazyNamespaceProxies = new Map<
    LazyRuntimeNamespaceKey,
    { proxy: object; pin: () => void }
  >();
  const resolveNamespace = (namespace: LazyRuntimeNamespaceKey): object => {
    const value = Reflect.get(resolveRuntime(), namespace);
    if (!value || (typeof value !== "object" && typeof value !== "function")) {
      throw new TypeError(`Plugin runtime namespace "${namespace}" is unavailable`);
    }
    return value;
  };
  const getLazyNamespaceProxy = (namespace: LazyRuntimeNamespaceKey): object => {
    const existing = lazyNamespaceProxies.get(namespace);
    if (existing) {
      return existing.proxy;
    }
    let pinnedTarget: object | undefined;
    const pin = (): object => (pinnedTarget ??= resolveNamespace(namespace));
    const proxy = createDeferredObjectProxy({
      resolve: pin,
      isResolved: () => pinnedTarget !== undefined || resolvedRuntime !== null,
    });
    lazyNamespaceProxies.set(namespace, { proxy, pin });
    return proxy;
  };
  const getRuntimeProperty = (prop: PropertyKey, ...receiver: [] | [unknown]): unknown => {
    if (isLazyRuntimeNamespaceKey(prop)) {
      const existingProxy = lazyNamespaceProxies.get(prop);
      if (existingProxy) {
        return existingProxy.proxy;
      }
    }
    if (!resolvedRuntime) {
      if (
        prop === "gateway" ||
        prop === "hooks" ||
        prop === "nodes" ||
        prop === "subagent" ||
        prop === "modelAuth" ||
        prop === "modelConfig"
      ) {
        const value = params.runtimeOptions?.[prop];
        if (value !== undefined) {
          return value;
        }
      }
      if (prop === "version") {
        return VERSION;
      }
      if (
        prop === "capabilities" ||
        prop === "config" ||
        prop === "llm" ||
        prop === "state" ||
        prop === "system"
      ) {
        return base[prop];
      }
      if (isLazyRuntimeNamespaceKey(prop)) {
        return getLazyNamespaceProxy(prop);
      }
    }
    return receiver.length === 0
      ? Reflect.get(resolveRuntime(), prop)
      : Reflect.get(resolveRuntime(), prop, receiver[0]);
  };
  const setNamespaceProperty = (
    target: PluginRuntime,
    prop: PropertyKey,
    value: unknown,
    ...receiver: [] | [unknown]
  ): boolean => {
    const namespaceKey = isLazyRuntimeNamespaceKey(prop) ? prop : undefined;
    const namespaceEntry = namespaceKey ? lazyNamespaceProxies.get(namespaceKey) : undefined;
    namespaceEntry?.pin();
    const updated =
      receiver.length === 0
        ? Reflect.set(Object.hasOwn(target, prop) ? target : resolveRuntime(), prop, value)
        : Reflect.set(
            Object.hasOwn(target, prop) ? target : resolveRuntime(),
            prop,
            value,
            receiver[0],
          );
    if (updated && namespaceKey) {
      lazyNamespaceProxies.delete(namespaceKey);
    }
    return updated;
  };
  const resolveLazyRuntimeDescriptor = (prop: PropertyKey): PropertyDescriptor | undefined => {
    if (resolvedRuntime || !Object.hasOwn(LAZY_RUNTIME_PROPERTIES, prop)) {
      return Reflect.getOwnPropertyDescriptor(resolveRuntime() as object, prop);
    }
    const descriptor: PropertyDescriptor = {
      configurable: true,
      enumerable: true,
      get() {
        return getRuntimeProperty(prop);
      },
    };
    if (prop !== "modelAuth" && prop !== "modelConfig" && prop !== "llm") {
      descriptor.set = (value: unknown) => {
        setNamespaceProperty(runtimeTarget, prop, value);
      };
    }
    return descriptor;
  };
  let preparingOwner = true;
  const runtimeTarget = {} as PluginRuntime;
  const runtime = new Proxy(runtimeTarget, {
    get: (target, prop, receiver) =>
      Object.hasOwn(target, prop)
        ? Reflect.get(target, prop, receiver)
        : getRuntimeProperty(prop, receiver),
    set(target, prop, value, receiver) {
      return setNamespaceProperty(target, prop, value, receiver);
    },
    has(target, prop) {
      return (
        Object.hasOwn(target, prop) ||
        Object.hasOwn(LAZY_RUNTIME_PROPERTIES, prop) ||
        Reflect.has(resolveRuntime(), prop)
      );
    },
    ownKeys(target) {
      return [...Object.keys(LAZY_RUNTIME_PROPERTIES), ...Reflect.ownKeys(target)];
    },
    getOwnPropertyDescriptor(target, prop) {
      return (
        Reflect.getOwnPropertyDescriptor(target, prop) ??
        (preparingOwner ? undefined : resolveLazyRuntimeDescriptor(prop))
      );
    },
    defineProperty(target, prop, attributes) {
      const namespaceKey = !preparingOwner && isLazyRuntimeNamespaceKey(prop) ? prop : undefined;
      const namespaceEntry = namespaceKey ? lazyNamespaceProxies.get(namespaceKey) : undefined;
      namespaceEntry?.pin();
      const defined = Reflect.defineProperty(
        preparingOwner || Object.hasOwn(target, prop) ? target : resolveRuntime(),
        prop,
        attributes,
      );
      if (defined && namespaceKey) {
        lazyNamespaceProxies.delete(namespaceKey);
      }
      return defined;
    },
    deleteProperty(target, prop) {
      const namespaceKey = isLazyRuntimeNamespaceKey(prop) ? prop : undefined;
      const namespaceEntry = namespaceKey ? lazyNamespaceProxies.get(namespaceKey) : undefined;
      namespaceEntry?.pin();
      const deleted = Reflect.deleteProperty(
        Object.hasOwn(target, prop) ? target : resolveRuntime(),
        prop,
      );
      if (deleted && namespaceKey) {
        lazyNamespaceProxies.delete(namespaceKey);
      }
      return deleted;
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(resolveRuntime() as object);
    },
  });
  prepareGatewayContextBindingOwner(runtime);
  preparingOwner = false;
  const subagent: unknown = params.runtimeOptions
    ? Object.getOwnPropertyDescriptor(params.runtimeOptions, "subagent")?.value
    : undefined;
  if (subagent && typeof subagent === "object") {
    bindGatewayContextResolver(runtime, getGatewayContextResolver(subagent));
  }
  return runtime;
}

function kindIncludes(kind: unknown, target: string): boolean {
  return kind === target || (Array.isArray(kind) && kind.includes(target));
}

export function formatBundledChannelWrongLoaderError(kind: unknown): string | null {
  if (kindIncludes(kind, "bundled-channel-setup-entry")) {
    return "bundled channel setup entry requires setup-runtime loader";
  }
  if (kindIncludes(kind, "bundled-channel-entry")) {
    return "bundled channel entry requires setup-runtime loader";
  }
  return null;
}

export type PluginModuleLoader = ReturnType<typeof createPluginModuleLoader>;
