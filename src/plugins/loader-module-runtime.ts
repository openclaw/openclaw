import fs from "node:fs/promises";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { formatErrorMessage } from "../infra/errors.js";
import { toSafeImportPath } from "../shared/import-specifier.js";
import { VERSION } from "../version.js";
import { runPluginRegistration } from "./api-lifecycle.js";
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
import { resolveBundledPluginStateOperationCaptureAsync } from "./plugin-state-operation-module-loader.js";
import {
  getPluginRegistryInspectionResources,
  type PluginRegistryInspectionResources,
} from "./registry-inspection-resources.js";
import { getPluginRegistryResourceOwner, isPluginRegistryRetired } from "./registry-lifecycle.js";
import { getPluginRegistryRuntime } from "./registry-runtime-binding.js";
import type { PluginRecord, PluginRegistry } from "./registry-types.js";
import { withPluginRegistrationContext } from "./runtime.js";
import { prepareGatewayContextBindingOwner } from "./runtime/gateway-context-binding-owner.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
} from "./runtime/gateway-request-scope.js";
import { getPluginRuntimeGenerationRegistry } from "./runtime/generation-state.js";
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

// Preserve the existing enumeration order, appending surfaces added to the runtime contract.
// Scoped runtime proxies also ask for descriptors after their get trap returns.
const LAZY_RUNTIME_PROPERTIES = {
  version: true,
  decisions: true,
  gateway: true,
  config: true,
  agent: true,
  subagent: true,
  system: true,
  media: true,
  mediaUnderstanding: true,
  tts: true,
  channel: true,
  events: true,
  logging: true,
  state: true,
  modelAuth: true,
  imageGeneration: true,
  videoGeneration: true,
  musicGeneration: true,
  llm: true,
  hooks: true,
  nodes: true,
  sandbox: true,
  worktrees: true,
  webSearch: true,
  modelConfig: true,
  capabilities: true,
  skills: true,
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

export function createBorrowedGatewayRuntimeOptions(params: {
  shouldActivate: boolean;
  borrowedGatewayRuntime?: PluginRuntime;
  usesProcessEnv: boolean;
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
  const resolveRuntimeContextsFromRegistry = (
    registry: PluginRegistry | null | undefined,
    self: PluginRuntime | undefined,
  ) => {
    if (!registry || isPluginRegistryRetired(registry)) {
      return undefined;
    }
    const candidate = getPluginRegistryRuntime(getPluginRegistryResourceOwner(registry));
    if (!candidate || candidate === self) {
      return undefined;
    }
    try {
      return candidate.channel.runtimeContexts;
    } catch {
      return undefined;
    }
  };
  const channelRuntimeContextsOverlay = params.usesProcessEnv
    ? () => {
        const self = params.getSelfRuntime();
        return (
          resolveRuntimeContextsFromRegistry(getPluginRuntimeGenerationRegistry(), self) ??
          resolveRuntimeContextsFromRegistry(
            getPluginRuntimeGatewayRequestScope()?.pluginRegistry,
            self,
          )
        );
      }
    : undefined;
  const channelRuntimeContextsDonor =
    !params.shouldActivate && params.usesProcessEnv && params.borrowedGatewayRuntime
      ? () => {
          const self = params.getSelfRuntime();
          const donor = params.borrowedGatewayRuntime;
          if (!donor || donor === self) {
            return undefined;
          }
          try {
            return donor.channel.runtimeContexts;
          } catch {
            return undefined;
          }
        }
      : undefined;
  return {
    ...params.runtimeOptions,
    modelAuth: params.runtimeOptions?.modelAuth ?? { ...params.defaultModelAuth },
    modelConfig: params.runtimeOptions?.modelConfig ?? { ...params.defaultModelConfig },
    subagent: params.runtimeOptions?.subagent ?? subagent,
    nodes: params.runtimeOptions?.nodes ?? nodes,
    channelRuntimeContextsOverlay:
      params.runtimeOptions?.channelRuntimeContextsOverlay ?? channelRuntimeContextsOverlay,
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
  /** Explicit development reload targets; empty unless the Gateway opted in. */
  bundledCodeReloadPluginIds?: readonly string[];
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
    record: PluginRecord;
    rootDir: string;
    registry: PluginRegistry;
    standalone?: boolean;
    /** Installer-proven identity when the plugin source cannot change in place. */
    immutableInstallIdentity?: string;
  };
  // Only uncached inspections of immutable installs may share evaluated code.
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
      const expected = captured.expectedSourceDigests?.[owner.record.id];
      if (expected !== undefined && instance.sourceDigest !== expected) {
        throw new Error(`Plugin ${owner.record.id} captured source changed after installation`);
      }
      return instance.loadModule(modulePath);
    });
  return Object.assign(load, {
    async prepare(modulePath: string, owner: Owner): Promise<void> {
      // Compute workers already own retained native-ESM source captures. Keep their
      // inline acquisition path so a prepared artifact cannot compete with that owner.
      // An inspection that joins a retained native ESM artifact binds it synchronously;
      // acquiring another worker capture would only be discarded.
      const retained = () =>
        hasRetainedNativeEsmArtifact({
          origin: owner.record.origin,
          source: modulePath,
          ...inspection(owner),
          devSourceRoot: captured.devSourceRoot,
          pluginSdkResolution: captured.pluginSdkResolution,
          registry: owner.registry,
        });
      if (!isMainThread || getPluginInstance(owner.record) || retained()) {
        return;
      }
      await withPluginCache(cache, async () => {
        const bundledCodeReload = reloadsBundledCode(owner);
        const sharedBundled = owner.record.origin === "bundled" && !bundledCodeReload;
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
          ? await prepareBundledIdentity(owner.record.id, owner.rootDir)
          : undefined;
        const preparedArtifact = capture
          ? await (
              await import("./plugin-generation-worker.js")
            ).preparePluginGenerationArtifact(capture)
          : undefined;
        try {
          if (cache.retirement || isPluginRegistryRetired(owner.registry)) {
            throw new PluginInventoryRetiredError();
          }
          // Reentrant loading may have installed this exact owner while acquisition
          // yielded, or a concurrent inspection retained the same native ESM artifact.
          // Never replace its module identity with a second capture.
          if (getPluginInstance(owner.record) || retained()) {
            await preparedArtifact?.artifact.disposeAsync();
            return;
          }
          const instance = new PluginInstance(owner.record.id, owner);
          instance.run(() =>
            bindPluginInstanceModuleLoader({
              ...binding(modulePath, owner, instance),
              preparedArtifact,
              preparedBundledIdentity,
              stateOperations: sharedBundled && !capture ? false : undefined,
            }),
          );
        } catch (error) {
          await preparedArtifact?.artifact.disposeAsync();
          throw error;
        }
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

/** Lazily materializes the broad plugin runtime only when registration reads it. */
export function createLazyPluginRuntime(params: {
  devSourceRoot?: string | null;
  pluginSdkResolution?: PluginSdkResolutionPreference;
  runtimeOptions?: CreatePluginRuntimeOptions;
  inspectionResources?: PluginRegistryInspectionResources;
}): PluginRuntime {
  // Inspections own their cache through physical disposal; raw runtime views retain theirs.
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
  const getRuntimeProperty = (prop: PropertyKey, ...receiver: [] | [unknown]): unknown => {
    // Prepared metadata and host facades must not initialize broad runtime services.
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
    }
    return receiver.length === 0
      ? Reflect.get(resolveRuntime(), prop)
      : Reflect.get(resolveRuntime(), prop, receiver[0]);
  };
  const resolveLazyRuntimeDescriptor = (prop: PropertyKey): PropertyDescriptor | undefined => {
    // Once loaded, assignment through the proxy must see the owner's real descriptor.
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
    // Host and policy facets retain their getter-only contract before loading too.
    if (prop !== "modelAuth" && prop !== "modelConfig" && prop !== "llm") {
      descriptor.set = (value: unknown) => {
        Reflect.set(resolveRuntime() as object, prop, value);
      };
    }
    return descriptor;
  };
  let preparingOwner = true;
  const runtime = new Proxy({} as PluginRuntime, {
    get: (target, prop, receiver) =>
      Object.hasOwn(target, prop)
        ? Reflect.get(target, prop, receiver)
        : getRuntimeProperty(prop, receiver),
    set(target, prop, value, receiver) {
      return Reflect.set(
        Object.hasOwn(target, prop) ? target : resolveRuntime(),
        prop,
        value,
        receiver,
      );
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
      return Reflect.defineProperty(
        preparingOwner || Object.hasOwn(target, prop) ? target : resolveRuntime(),
        prop,
        attributes,
      );
    },
    deleteProperty(target, prop) {
      return Reflect.deleteProperty(Object.hasOwn(target, prop) ? target : resolveRuntime(), prop);
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(resolveRuntime() as object);
    },
  });
  // Reserve this proxy's private owner slot without initializing its broad runtime.
  prepareGatewayContextBindingOwner(runtime);
  preparingOwner = false;
  // Injected accessors remain deferred. A plain host facet can carry its owner
  // without reading a lazy runtime surface or initializing broad services.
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
