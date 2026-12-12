import fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread, workerData } from "node:worker_threads";
import type { JitiOptions, JitiResolveOptions } from "jiti";
import { isNativeEsmPackage } from "../infra/native-module-format.js";
import { isPathInside } from "../infra/path-guards.js";
import { resolveGlobalMap, resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createJiti } from "./jiti-factory.js";
import {
  resolvePluginLoaderTryNative,
  isPluginSourceModulePath,
  supportsBunRuntimeOnResolveTargets,
  useNodeModuleHooks,
} from "./native-module-require.js";
import {
  bundledPluginCaptureInputs,
  pluginCacheRootFor,
  withBundledPluginReloadSource,
} from "./plugin-bundled-reload.js";
import type { InspectionNativeEsmRetention, PluginModuleLoader } from "./plugin-cache-artifacts.js";
import { bindPluginCacheRoot, getPluginCache, withPluginCache } from "./plugin-cache.js";
import {
  capturePluginGenerationArtifact,
  type PluginGenerationArtifact,
} from "./plugin-generation-artifact.js";
import { getPluginGenerationMetrics } from "./plugin-generation-metrics.js";
import { pluginInstanceInvocation } from "./plugin-instance-invocation.js";
import {
  registerPluginInstanceModuleResolver,
  retainedNativeEsmOwners,
} from "./plugin-instance-module-resolver.js";
import { getPluginInstanceOwner } from "./plugin-instance-scope.js";
import { getCachedPluginModuleLoader } from "./plugin-module-loader-cache.js";
import {
  preparePluginModuleLoaderRecovery,
  type PluginInstanceModuleLoaderParams,
} from "./plugin-module-loader-recovery.js";
import { bindNativePluginInstanceModuleLoader } from "./plugin-native-module-loader.js";
import { installOpenClawPluginSdkNativeResolver } from "./plugin-sdk-native-resolver.js";
import { bindSharedPluginModuleLoader } from "./plugin-shared-module-loader.js";
import {
  buildPluginTypeScriptSource,
  PLUGIN_SOURCE_RESOLVE_PREFIX,
  type PluginSourceFile,
  type PluginSourceLoadMode,
} from "./plugin-source-build.js";
import { inspectPluginTypeScriptExecutionFacts } from "./plugin-source-references.js";
import { captureBundledPluginStateOperationModules } from "./plugin-state-operation-module-loader.js";
import { bindPluginStateOperationModuleSource } from "./plugin-state-operation-source.js";
import type { PluginRegistry } from "./registry-types.js";
import { getPluginRuntimeLoadContextState } from "./runtime/load-context-state.js";
import { preparePluginLoaderAliases, isPluginSdkAliasSpecifier } from "./sdk-alias.js";
import { recordPluginSdkDeprecatedImport } from "./sdk-deprecated-imports.js";

type SourceBuilds = Map<string, ReturnType<typeof buildPluginTypeScriptSource>>;
type RetainedNativeEsm = {
  artifact?: PluginGenerationArtifact;
  builds: SourceBuilds;
  modules: Map<string, unknown>;
  loaded: boolean;
  owners: Set<PluginInstanceModuleLoaderParams["instance"]>;
};

const retainedNativeEsmModules = resolveGlobalMap<string, RetainedNativeEsm>(
  Symbol.for("openclaw.retainedNativeEsmPluginModules"),
);
const inspectionNativeEsmModules = resolveGlobalSingleton(
  Symbol.for("openclaw.inspectionNativeEsmPluginModules"),
  () => new WeakMap<InspectionNativeEsmRetention, Map<string, RetainedNativeEsm>>(),
);

function inspectionModulesFor(retention: InspectionNativeEsmRetention) {
  let entries = inspectionNativeEsmModules.get(retention);
  if (!entries) {
    entries = new Map();
    inspectionNativeEsmModules.set(retention, entries);
    const owned = entries;
    const takeEntries = (idleOnly: boolean) => {
      const targets: Array<{ builds: SourceBuilds; artifact?: PluginGenerationArtifact }> = [];
      for (const [key, retained] of owned) {
        if (idleOnly && retained.owners.size > 0) {
          continue;
        }
        owned.delete(key);
        const artifact = retained.artifact;
        retained.artifact = undefined;
        retained.modules.clear();
        targets.push({ builds: retained.builds, artifact });
      }
      return targets;
    };
    const disposeTargets = async (
      targets: Array<{ builds: SourceBuilds; artifact?: PluginGenerationArtifact }>,
    ) => {
      const errors: unknown[] = [];
      for (const target of targets) {
        try {
          await disposeModuleSources(target.builds, target.artifact);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(
          errors,
          errors
            .map((error) => (error instanceof Error ? error.message : String(error)))
            .join("; "),
        );
      }
    };
    retention.disposeIdle = () => {
      const targets = takeEntries(true);
      return targets.length > 0 ? disposeTargets(targets) : undefined;
    };
    retention.dispose = () => disposeTargets(takeEntries(false));
  }
  return entries;
}

type RetainedNativeEsmTarget = Pick<
  PluginInstanceModuleLoaderParams,
  | "origin"
  | "source"
  | "nativeRecovery"
  | "recoverySourceMap"
  | "inspectionSourceIdentity"
  | "inspectionRetention"
  | "devSourceRoot"
  | "pluginSdkResolution"
> & { registry: PluginRegistry | undefined };

function retainedNativeEsmLocation(target: RetainedNativeEsmTarget) {
  // Bundled modules use the shared host loader; embedded entries may have no disk file.
  if (target.origin === "bundled") {
    return undefined;
  }
  // Explicit recovery keeps its own source custody and must not join an installed entry.
  if (target.nativeRecovery || target.recoverySourceMap) {
    return undefined;
  }
  const retention = isMainThread ? target.inspectionRetention : undefined;
  if (
    !retention &&
    (isMainThread ||
      workerData === null ||
      typeof workerData !== "object" ||
      !("sourceCaptureDirectory" in workerData))
  ) {
    return undefined;
  }
  const extension = path.extname(target.source).toLowerCase();
  if (extension !== ".mjs" && (extension !== ".js" || !isNativeEsmPackage(target.source))) {
    return undefined;
  }
  const workspace = getPluginRuntimeLoadContextState(target.registry)?.workspaceDir;
  const source = fs.realpathSync(target.source);
  if (!retention) {
    return { entries: retainedNativeEsmModules, key: `${source}\0${workspace ?? ""}` };
  }
  // Only the inventory's admitted entry/workspace pairs can grow this map. A replacement
  // inventory owns new code; old borrowers keep their capture until admission retires.
  if (
    target.origin !== "global" ||
    target.inspectionSourceIdentity === undefined ||
    retention.sources.get(source) !== target.inspectionSourceIdentity ||
    workspace === undefined ||
    !retention.workspaces.has(workspace) ||
    retention.devSourceRoot !== target.devSourceRoot
  ) {
    return undefined;
  }
  return {
    entries: inspectionModulesFor(retention),
    key: JSON.stringify([source, workspace, target.pluginSdkResolution ?? "auto"]),
  };
}

/** Whether a load would reuse an already captured and retained native ESM artifact. */
export function hasRetainedNativeEsmArtifact(target: RetainedNativeEsmTarget): boolean {
  const location = retainedNativeEsmLocation(target);
  return location !== undefined && location.entries.get(location.key)?.artifact !== undefined;
}

function retainedNativeEsmFor(
  params: PluginInstanceModuleLoaderParams,
): RetainedNativeEsm | undefined {
  const location = retainedNativeEsmLocation({
    ...params,
    registry: getPluginInstanceOwner(params.instance)?.registry,
  });
  if (!location) {
    return undefined;
  }
  const { entries, key } = location;
  let retained = entries.get(key);
  if (!retained) {
    retained = {
      builds: new Map(),
      modules: new Map(),
      loaded: false,
      owners: new Set(),
    };
    entries.set(key, retained);
  }
  return retained;
}

function retainedNativeEsmOwner(retained: RetainedNativeEsm) {
  const requested = pluginInstanceInvocation.getStore()?.instance;
  if (requested && retained.owners.has(requested)) {
    return requested;
  }
  if (!requested && retained.owners.size === 1) {
    return retained.owners.values().next().value!;
  }
  throw new Error("Plugin native ESM capture has no live workspace owner for this load");
}

function createSourceOutputLookup(builds: SourceBuilds) {
  const sourceForOutput = (filename: string): PluginSourceFile => {
    for (const build of builds.values()) {
      const source = build.sourceForOutput(filename);
      if (source) {
        return source;
      }
    }
    return { source: filename };
  };
  return {
    sourceForOutput,
    moduleSource: (filename: string) => {
      const entry = sourceForOutput(filename);
      return entry.generated ? filename : entry.source;
    },
  };
}

function disposeModuleSources(builds: SourceBuilds, artifact?: PluginGenerationArtifact) {
  for (const build of builds.values()) {
    build.dispose();
  }
  builds.clear();
  return artifact?.disposeAsync();
}

function ownsNativeEsmResolution(
  retained: RetainedNativeEsm,
  instance: PluginInstanceModuleLoaderParams["instance"],
): boolean {
  const requested = pluginInstanceInvocation.getStore()?.instance;
  if (!requested) {
    return true;
  }
  if (retainedNativeEsmOwners.get(requested) !== retained) {
    return false;
  }
  if (!retained.owners.has(requested)) {
    throw new Error("Plugin native ESM capture has no live workspace owner for this load");
  }
  return requested === instance;
}

// These callbacks retain code custody, never the generation that first captured it.
function retainedNativeEsmExecution(retained: RetainedNativeEsm) {
  return <T>(run: () => T): T => retainedNativeEsmOwner(retained).run(run);
}

/** Runtime and setup share code identity policy while keeping separate instance authority. */
export function bindPluginInstanceModuleLoader(input: PluginInstanceModuleLoaderParams): void {
  const params = withBundledPluginReloadSource(input);
  const cache = getPluginCache();
  if (params.origin === "bundled" && !params.reloadBundledCode) {
    if (params.expectedSourceDigest !== undefined) {
      throw new Error("Source digest validation is not applicable to core-bundled runtime modules");
    }
    // Recaptured bundled code leaves native ESM jobs alive after its inventory retires.
    let loader: PluginModuleLoader;
    if (params.createHostModuleLoader) {
      loader = params.createHostModuleLoader();
    } else {
      installOpenClawPluginSdkNativeResolver({
        moduleUrl: import.meta.url,
        pluginModulePath: params.source,
        devSourceRoot: params.devSourceRoot,
        pluginSdkResolution: params.pluginSdkResolution,
      });
      loader = getCachedPluginModuleLoader({
        modulePath: params.source,
        importerUrl: import.meta.url,
        devSourceRoot: params.devSourceRoot,
        pluginSdkResolution: params.pluginSdkResolution,
      });
    }
    bindSharedPluginModuleLoader({
      instance: params.instance,
      rootDir: params.rootDir,
      preparedIdentity: params.preparedBundledIdentity,
      cache,
      loader,
      source:
        params.stateOperations === false
          ? undefined
          : captureBundledPluginStateOperationModules({
              rootDir: params.rootDir,
              source: params.source,
              devSourceRoot: params.devSourceRoot,
              pluginSdkResolution: params.pluginSdkResolution,
              preparedArtifact: params.preparedArtifact?.artifact,
            }),
    });
    return;
  }
  // Native ESM jobs cannot be unloaded. Reuse code within its worker or inspection
  // inventory, while each registration owns its authority and resolver hooks.
  const retained = retainedNativeEsmFor(params);
  const sourceBuilds: SourceBuilds = retained?.builds ?? new Map();
  const { sourceForOutput, moduleSource } = createSourceOutputLookup(sourceBuilds);
  retained?.owners.add(params.instance);
  if (retained) {
    retainedNativeEsmOwners.set(params.instance, retained);
  }
  const reusedArtifact = retained?.artifact;
  const metrics = getPluginGenerationMetrics();
  if (reusedArtifact && metrics) {
    metrics.captureReuse++;
  }
  let artifact: PluginGenerationArtifact;
  try {
    params.preparedArtifact?.attachModuleSource(moduleSource);
    artifact =
      reusedArtifact ??
      params.preparedArtifact?.artifact ??
      capturePluginGenerationArtifact(
        ...bundledPluginCaptureInputs(params),
        retained ? retainedNativeEsmExecution(retained) : (run) => params.instance.run(run),
        moduleSource,
        params.nativeRecovery,
        undefined,
        params.bundledReloadSource,
      );
    if (
      params.expectedSourceDigest !== undefined &&
      artifact.sourceDigest !== params.expectedSourceDigest
    ) {
      if (!reusedArtifact) {
        artifact.dispose();
      }
      throw new Error(
        `Plugin ${params.instance.pluginId} source changed after installation; inspect it before reloading.`,
      );
    }
  } catch (error) {
    retained?.owners.delete(params.instance);
    throw error;
  }
  if (retained) {
    retained.artifact = artifact;
  }
  bindPluginCacheRoot(params.rootDir, pluginCacheRootFor(params, artifact.sourceRoot));
  params.instance.sourceDigest = artifact.sourceDigest;
  params.instance.onModuleDispose(() => {
    retained?.owners.delete(params.instance);
    if (retained) {
      if (retained.loaded || retained.owners.size > 0) {
        return undefined;
      }
      retained.artifact = undefined;
      retained.modules.clear();
    }
    return disposeModuleSources(sourceBuilds, artifact);
  });
  const bindRecoveredModuleLoader = preparePluginModuleLoaderRecovery(
    params,
    artifact,
    bindPluginInstanceModuleLoader,
  );
  const capturedEntry = retained && artifact.resolve(params.source);
  const bindModuleLoader: typeof bindRecoveredModuleLoader = (load, hasSource) =>
    bindRecoveredModuleLoader(
      retained
        ? (source) => {
            const captured = artifact.resolve(source);
            if (retained.modules.has(captured)) {
              return retained.modules.get(captured);
            }
            const value = load(source);
            retained.modules.set(captured, value);
            retained.loaded ||= captured === capturedEntry;
            return value;
          }
        : load,
      hasSource,
      (source) => (artifact.hasSource(source) ? artifact.resolve(source) : undefined),
    );
  const aliases = preparePluginLoaderAliases({
    modulePath: params.source,
    argv1: process.argv[1],
    moduleUrl: import.meta.url,
    pluginSdkResolution: params.pluginSdkResolution,
    devSourceRoot: params.devSourceRoot,
  });
  if (aliases.packageRoot && !reusedArtifact) {
    artifact.linkHost(aliases.packageRoot);
  }
  bindPluginStateOperationModuleSource({ ...params, artifact });
  installOpenClawPluginSdkNativeResolver({
    moduleUrl: import.meta.url,
    pluginModulePath: params.source,
    devSourceRoot: params.devSourceRoot,
    allowedParentRoots: [artifact.boundaryRoot],
    pluginSdkResolution: params.pluginSdkResolution,
  });
  if (!useNodeModuleHooks()) {
    const capturedSource = artifact.resolve(params.source);
    artifact.prepareModule(capturedSource);
    const bunSourceFacts =
      process.versions.bun && isPluginSourceModulePath(params.source)
        ? inspectPluginTypeScriptExecutionFacts(
            params.source,
            fs.readFileSync(params.source, "utf8"),
            createJiti(params.source, { fsCache: false, moduleCache: false, tryNative: false }),
          )
        : undefined;
    for (const { specifier } of bunSourceFacts?.staticImports ?? []) {
      if (path.isAbsolute(specifier) || specifier.startsWith("file:")) {
        artifact.captureModule(capturedSource, specifier, ["node", "module-sync", "import"]);
      }
    }
    const bunNeedsNativeSource =
      Boolean(process.versions.bun) &&
      supportsBunRuntimeOnResolveTargets() &&
      (bunSourceFacts?.hasComputedImport === true ||
        bunSourceFacts?.staticImports.some(
          ({ specifier, sideEffect }) => sideEffect && /\.cjs(?:[?#].*)?$/u.test(specifier),
        ) === true);
    const tryNative =
      process.env.JITI_JSX === "1" || process.env.JITI_JSX === "true"
        ? false
        : bunNeedsNativeSource
          ? true
          : undefined;
    const effectiveTryNative = tryNative ?? resolvePluginLoaderTryNative(params.source);
    const loader = getCachedPluginModuleLoader({
      modulePath: params.source,
      importerUrl: import.meta.url,
      devSourceRoot: params.devSourceRoot,
      pluginSdkResolution: params.pluginSdkResolution,
      tryNative,
      aliasMap: {
        ...aliases.getAliasMap(),
        ...artifact.sourceAliases,
      },
    });
    bindNativePluginInstanceModuleLoader(
      {
        ...params,
        bindModuleLoader,
        ownsResolution: retained
          ? () => ownsNativeEsmResolution(retained, params.instance)
          : undefined,
      },
      cache,
      artifact,
      loader,
      aliases.sdkRoots,
      !effectiveTryNative,
    );
    return;
  }
  const nativeRequire = createRequire(params.source);
  const createPaths = (source: string, options?: JitiOptions) => ({
    resolver: createJiti(source, {
      ...options,
      fsCache: false,
      moduleCache: false,
      alias: artifact.sourceAliases,
    }),
    targets: new Map<string, string | undefined>(),
  });
  // Match startup's config selection once; unused parents must not validate their configs eagerly.
  const entryPaths = createPaths(params.source);
  const pathResolvers = new Map([[artifact.resolve(params.source), entryPaths]]);
  const tsconfigPaths = entryPaths.resolver.options.tsconfigPaths;
  const demandedModules = new Map<string, { url: string } | { error: unknown }>();
  let resolvingPaths = false;
  const prepareSource = (
    filename: string,
    mode?: PluginSourceLoadMode,
    nativeFormat?: string | null,
  ) => {
    const root = artifact.moduleRoot(filename);
    if (!root) {
      return filename;
    }
    return params.instance.run(() => {
      let build = sourceBuilds.get(root);
      if (!build) {
        build = buildPluginTypeScriptSource(root, artifact.executionAlias, artifact.sourceText);
        sourceBuilds.set(root, build);
      }
      return build.resolve(filename, mode, nativeFormat);
    });
  };
  // Captured sources and compiled outputs share this instance's private namespace.
  const boundaryUrl = pathToFileURL(artifact.boundaryRoot + path.sep).href;
  const unregister = registerPluginInstanceModuleResolver(boundaryUrl, {
    instance: params.instance,
    resolve(specifier, context, nextResolve) {
      if (retained && !ownsNativeEsmResolution(retained, params.instance)) {
        return nextResolve(specifier, context);
      }
      // Lazy native imports outlive the binding call. Only this graph's importers
      // borrow its SDK alias cache; callbacks may otherwise use a newer registry.
      const parent = context.parentURL;
      const parentEntry = parent?.startsWith(boundaryUrl)
        ? sourceForOutput(fileURLToPath(parent))
        : undefined;
      const parentSource = parentEntry?.source;
      const parentRoot = parentSource && artifact.moduleRoot(parentSource);
      const resolverSource =
        parentEntry?.generated && parentSource && artifact.sourceForCaptured(parentSource);
      // Generated helpers forward Jiti-only resolver options through this instance's owner.
      // Resolve-only replies carry no module execution or new global callback lifetime.
      if (
        resolverSource &&
        parentSource &&
        parentRoot &&
        specifier.startsWith(PLUGIN_SOURCE_RESOLVE_PREFIX)
      ) {
        return params.instance.run(() => {
          const requestJson = decodeURIComponent(
            specifier.slice(PLUGIN_SOURCE_RESOLVE_PREFIX.length),
          );
          // SAFETY: Generated resolver requests always encode this request/options tuple.
          const [request, options] = JSON.parse(requestJson) as [
            string,
            string | JitiResolveOptions,
          ];
          const query = typeof options === "string" ? { parentURL: options } : options;
          artifact.prepareDependency(parentSource, request);
          let paths = pathResolvers.get(parentSource);
          if (!paths) {
            paths = createPaths(resolverSource, entryPaths.resolver.options);
            pathResolvers.set(parentSource, paths);
          }
          const value = paths.resolver.esmResolve(request, {
            parentURL: pathToFileURL(parentSource),
            ...query,
          });
          return {
            shortCircuit: true,
            url: "data:application/json," + encodeURIComponent(JSON.stringify({ value })),
          };
        });
      }
      // Generated files resolve imports from their captured source's package and directory.
      const sharedModule = parentSource && artifact.sharedModule?.(parentSource, specifier);
      if (sharedModule) {
        // CommonJS default resolution rejects file URL specifiers; answer with the URL directly.
        return { shortCircuit: true, url: pathToFileURL(sharedModule).href };
      }
      const nativeContext =
        parentSource && parentRoot
          ? { ...context, parentURL: pathToFileURL(parentSource).href }
          : context;
      const sourceMode = !parentRoot
        ? undefined
        : parentEntry?.mode && parentEntry.mode !== "native"
          ? context.conditions.includes("require")
            ? "sync"
            : "async"
          : "native";
      let resolved =
        parentSource && parentRoot
          ? params.instance.run(() =>
              withPluginCache(cache, () => {
                if (
                  tsconfigPaths &&
                  !resolvingPaths &&
                  !isBuiltin(specifier) &&
                  !isPluginSdkAliasSpecifier(specifier) &&
                  !specifier.startsWith(".") &&
                  !specifier.startsWith("file:") &&
                  !path.isAbsolute(specifier)
                ) {
                  let paths = pathResolvers.get(parentSource);
                  if (!paths) {
                    const original = artifact.sourceForCaptured(parentSource);
                    if (!original) {
                      return nextResolve(specifier, nativeContext);
                    }
                    paths = createPaths(original, entryPaths.resolver.options);
                    pathResolvers.set(parentSource, paths);
                  }
                  const key = JSON.stringify([specifier, context.conditions]);
                  if (!paths.targets.has(key)) {
                    // Jiti's resolution-only native fallback can reenter these same Node hooks.
                    resolvingPaths = true;
                    try {
                      paths.targets.set(
                        key,
                        paths.resolver.esmResolve(specifier, {
                          parentURL: pathToFileURL(parentSource),
                          conditions: [...context.conditions],
                          try: true,
                        }),
                      );
                    } finally {
                      resolvingPaths = false;
                    }
                  }
                  const target = paths.targets.get(key);
                  if (target?.startsWith("file:")) {
                    const filename = fileURLToPath(target);
                    const captured = artifact.hasSource(filename)
                      ? artifact.resolve(filename)
                      : filename;
                    if (artifact.sourceForCaptured(captured)) {
                      return { shortCircuit: true, url: pathToFileURL(captured).href };
                    }
                  }
                }
                const key = JSON.stringify([parentSource, specifier, context.conditions]);
                const demanded = demandedModules.get(key);
                if (demanded) {
                  if ("error" in demanded) {
                    throw demanded.error;
                  }
                  return { shortCircuit: true, url: demanded.url };
                }
                // A captured ancestor can contain another version; prepare this importer's lookup first.
                artifact.prepareDependency(parentSource, specifier);
                let resolutionFailure: unknown;
                try {
                  const native = nextResolve(specifier, nativeContext);
                  if (
                    !(specifier.startsWith("file:") || path.isAbsolute(specifier)) ||
                    !native.url.startsWith("file:") ||
                    artifact.moduleRoot(sourceForOutput(fileURLToPath(native.url)).source) ||
                    // Resolved SDK URLs keep host identity just like their public specifiers.
                    aliases.sdkRoots.some((root) => isPathInside(root, fileURLToPath(native.url)))
                  ) {
                    return native;
                  }
                  resolutionFailure = new Error(`Plugin module ${specifier} was not captured`);
                } catch (error) {
                  if (
                    isBuiltin(specifier) ||
                    isPluginSdkAliasSpecifier(specifier) ||
                    !(error instanceof Error) ||
                    !("code" in error) ||
                    (error.code !== "MODULE_NOT_FOUND" && error.code !== "ERR_MODULE_NOT_FOUND")
                  ) {
                    throw error;
                  }
                  resolutionFailure = error;
                }
                try {
                  const captured = artifact.captureModule(
                    parentSource,
                    specifier,
                    context.conditions,
                  );
                  if (!captured) {
                    throw resolutionFailure;
                  }
                  if ("retryNative" in captured) {
                    const native = nextResolve(specifier, nativeContext);
                    demandedModules.set(key, { url: native.url });
                    return native;
                  }
                  const filename = fileURLToPath(captured.target);
                  const target =
                    (isPluginSourceModulePath(filename) || filename.endsWith(".jsx")) &&
                    artifact.moduleRoot(filename)
                      ? prepareSource(
                          filename,
                          sourceMode,
                          sourceMode === "native"
                            ? nextResolve(
                                context.conditions.includes("require")
                                  ? filename
                                  : pathToFileURL(filename).href,
                                nativeContext,
                              ).format
                            : undefined,
                        )
                      : filename;
                  captured.target.pathname = pathToFileURL(target).pathname;
                  const url = captured.target.href;
                  demandedModules.set(key, { url });
                  return { shortCircuit: true, url };
                } catch (captureError) {
                  demandedModules.set(key, { error: captureError });
                  throw captureError;
                }
              }),
            )
          : nextResolve(specifier, nativeContext);
      if (parentRoot && isPluginSdkAliasSpecifier(specifier)) {
        recordPluginSdkDeprecatedImport(params.instance.pluginId, specifier);
      }
      if (
        (parentRoot && resolved.url.startsWith("file:")) ||
        resolved.url.startsWith(boundaryUrl)
      ) {
        const resolvedFilename = fileURLToPath(resolved.url);
        const entry = sourceForOutput(resolvedFilename);
        const filename = entry.generated ? resolvedFilename : entry.source;
        const attributes = resolved.importAttributes ?? context.importAttributes;
        if (
          filename.endsWith(".json") &&
          parentRoot &&
          parentEntry?.mode &&
          (resolved.format === undefined || resolved.format === "json") &&
          attributes &&
          !Object.hasOwn(attributes, "type")
        ) {
          resolved = { ...resolved, importAttributes: { ...attributes, type: "json" } };
        }
        artifact.assertModuleAvailable(filename);
        artifact.prepareModule(filename);
        if (
          (isPluginSourceModulePath(filename) || filename.endsWith(".jsx")) &&
          artifact.moduleRoot(filename)
        ) {
          const url = new URL(resolved.url);
          url.pathname = pathToFileURL(
            prepareSource(filename, sourceMode, resolved.format),
          ).pathname;
          return { ...resolved, url: url.href };
        }
      }
      return resolved;
    },
  });
  params.instance.onModuleDispose(unregister);
  const results = new Map<string, { value: unknown } | { error: unknown }>();
  bindModuleLoader(
    (source) =>
      withPluginCache(cache, () => {
        const captured = artifact.resolve(source);
        let result = results.get(captured);
        if (!result) {
          try {
            const target =
              isPluginSourceModulePath(captured) || captured.endsWith(".jsx")
                ? prepareSource(captured, "sync")
                : captured;
            result = { value: nativeRequire(target) };
          } catch (error) {
            result = { error };
          }
          // Evaluation may have effects before failing. Never retry this entry through another loader.
          results.set(captured, result);
        }
        if ("error" in result) {
          throw result.error;
        }
        return result.value;
      }),
    artifact.hasSource,
  );
}
