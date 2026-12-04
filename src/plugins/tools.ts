/** Builds agent tools registered by plugins, preserving plugin scope around callbacks and descriptors. */
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { normalizeToolPolicyName } from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { captureAgentWorkspaceReadiness } from "../agents/workspace-readiness.js";
import { normalizeConversationReadInvocationOrigin } from "../channels/plugins/conversation-read-origin.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  getLoadedRuntimePluginRegistry,
  createRuntimePluginManifestLookup,
} from "./active-runtime-registry.js";
import {
  isBundledConversationReadToolRegistration,
  isHostRestrictedConversationReadTool,
  registrationIncludesHostRestrictedConversationReadTool,
} from "./compat/conversation-read-tools.js";
import type { PluginMetadataSnapshotScopeRunner } from "./current-plugin-metadata-snapshot.js";
import { acquirePluginRegistryForInspection, loadPluginRegistryHandle } from "./loader.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import { hasManifestToolAvailability } from "./manifest-tool-availability.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import type { PluginMetadataManifestView } from "./plugin-metadata-snapshot.types.js";
import { capturePluginLifecycleAuthority } from "./registry-lifecycle.js";
import type { PluginRegistry, PluginToolRegistration } from "./registry-types.js";
import { getPluginRegistryState, getPluginRegistryVersion } from "./runtime-state.js";
import { getPluginRuntimeLoadContextState } from "./runtime/load-context-state.js";
import {
  buildPluginRuntimeLoadOptions,
  setPluginRuntimeLoadContext,
  type PluginRuntimeLoadContext,
} from "./runtime/load-context.js";
import { createPluginToolFactoryContext } from "./tool-factory-context.js";
import {
  bindPluginToolCallbacks,
  createPluginToolFactoryResolver,
} from "./tool-factory-runtime.js";
import type { PluginToolConstructionCap } from "./tool-grant-allowlist.js";
import {
  createPluginToolInspection,
  inspectionToolOwners,
  samePluginToolSource,
} from "./tool-inspection-state.js";
import {
  denylistBlocksName,
  denylistBlocksPlugin,
  normalizeDenylist,
  resolvePluginToolLoadState,
  type PluginToolLoadState,
  type PreparedPluginToolRuntime,
} from "./tool-load-state.js";
import { setPluginToolMeta } from "./tool-metadata.js";
import type { OpenClawPluginToolContext } from "./types.js";

export function ensureStandalonePluginToolRegistryLoaded(params: {
  context: OpenClawPluginToolContext;
  toolAllowlist?: string[];
  allowGatewaySubagentBinding?: boolean;
}): PluginRegistry | undefined {
  const loadState = resolvePluginToolLoadState(params);
  if (!loadState) {
    return undefined;
  }
  return loadPluginRegistryHandle(loadState.loadOptions);
}

type PluginToolResolutionParams = {
  context: OpenClawPluginToolContext;
  /** Host-owned turn fence for factories and retained tool callbacks. */
  assertInvocationCurrent?: () => void;
  bindExecutionCapabilities?: Parameters<
    typeof createPluginToolFactoryContext
  >[0]["bindExecutionCapabilities"];
  existingToolNames?: Set<string>;
  clientCaps?: string[];
  toolAllowlist?: string[];
  toolDenylist?: string[];
  toolConstructionCap?: PluginToolConstructionCap;
  collisionWatchMatcher?: (normalizedToolName: string) => boolean;
  extraActiveToolNames?: ReadonlySet<string>;
  suppressNameConflicts?: boolean;
  allowGatewaySubagentBinding?: boolean;
  hasAuthForProvider?: OpenClawPluginToolContext["hasAuthForProvider"];
  env?: NodeJS.ProcessEnv;
  runtimeRegistry?: PluginRegistry;
  preparedRuntime?: PreparedPluginToolRuntime;
};

type PluginToolRegistryFacts = {
  registrations: Map<string, PluginToolRegistration[]>;
  findOwner: ReturnType<typeof createRuntimePluginManifestLookup>;
  settledOutcomes: Set<string>;
};

const registryToolFacts = new WeakMap<
  PluginRegistry,
  {
    version: number | undefined;
    loaderIdentity: object | undefined;
    snapshots: WeakMap<
      PluginMetadataManifestView["plugins"],
      WeakMap<PluginMetadataManifestView["byPluginId"], PluginToolRegistryFacts>
    >;
  }
>();

function preparePluginToolRegistry(registry: PluginRegistry, snapshot: PluginMetadataManifestView) {
  const version = getPluginRegistryVersion(registry);
  const loaderIdentity = getPluginRuntimeLoadContextState(registry)?.loaderCacheIdentity;
  // Registration is mutable until publication or loader completion. Metadata views can
  // differ within a generation; neither their source precedence nor turn authority is shared.
  const cacheable =
    !getPluginRegistryState()?.registrationContext &&
    (version !== undefined || loaderIdentity !== undefined);
  let generation = cacheable ? registryToolFacts.get(registry) : undefined;
  if (
    cacheable &&
    (!generation || generation.version !== version || generation.loaderIdentity !== loaderIdentity)
  ) {
    generation = { version, loaderIdentity, snapshots: new WeakMap() };
    registryToolFacts.set(registry, generation);
  }
  // Contract readers can project a fresh view around the same immutable metadata.
  let snapshots = generation?.snapshots.get(snapshot.plugins);
  if (generation && !snapshots) {
    snapshots = new WeakMap();
    generation.snapshots.set(snapshot.plugins, snapshots);
  }
  const cached = snapshots?.get(snapshot.byPluginId);
  if (cached) {
    return cached;
  }
  const registrations = new Map<string, PluginToolRegistration[]>();
  for (const entry of registry.tools) {
    const entries = registrations.get(entry.pluginId);
    if (entries) {
      entries.push(entry);
    } else {
      registrations.set(entry.pluginId, [entry]);
    }
  }
  const facts: PluginToolRegistryFacts = {
    registrations,
    findOwner: createRuntimePluginManifestLookup(registry, snapshot.plugins),
    settledOutcomes: new Set(
      registry.plugins
        .filter((record) => {
          const manifest = snapshot.byPluginId.get(record.id);
          return (
            (record.status === "disabled" || record.status === "error") &&
            manifest !== undefined &&
            record.origin === manifest.origin &&
            record.rootDir === manifest.rootDir &&
            record.source === manifest.source
          );
        })
        .map((record) => record.id),
    ),
  };
  snapshots?.set(snapshot.byPluginId, facts);
  return facts;
}

function recordToolDiagnostic(
  registry: PluginRegistry,
  diagnostic: PluginRegistry["diagnostics"][number],
): void {
  if (
    !registry.diagnostics.some(
      (entry) =>
        entry.level === diagnostic.level &&
        entry.pluginId === diagnostic.pluginId &&
        entry.source === diagnostic.source &&
        entry.message === diagnostic.message,
    )
  ) {
    registry.diagnostics.push(diagnostic);
  }
}

export type PluginToolInspectionScope = Omit<
  Parameters<typeof resolvePluginToolLoadState>[0],
  "preparedRuntime"
>;

/** One inspection owns registration; each selected agent still invokes its own tool factories. */
export async function acquirePluginToolInspectionRegistry(params: {
  loadContext: PluginRuntimeLoadContext;
  scopes: readonly PluginToolInspectionScope[];
  runWithPluginMetadataSnapshot?: PluginMetadataSnapshotScopeRunner;
}): Promise<{ registry?: PluginRegistry; release: () => Promise<void> }> {
  const inventory = new Map(
    (params.loadContext.manifestRegistry?.plugins ?? []).map((plugin) => [plugin.id, plugin]),
  );
  const selected = new Map<string, PluginManifestRecord>();
  for (const scope of params.scopes) {
    const select = () => resolvePluginToolLoadState({ ...scope, env: params.loadContext.env });
    const state = params.runWithPluginMetadataSnapshot
      ? params.runWithPluginMetadataSnapshot(
          {
            config: scope.context.config ?? params.loadContext.rawConfig,
            workspaceDir: scope.context.workspaceDir,
          },
          select,
        )
      : select();
    for (const id of state?.onlyPluginIds ?? []) {
      const manifest = inventory.get(id);
      if (!manifest || !samePluginToolSource(manifest, state?.snapshot.byPluginId.get(id))) {
        throw new Error(`Plugin tool inspection has conflicting source ownership for ${id}`);
      }
      selected.set(id, manifest);
    }
  }
  const acquisition = await acquirePluginRegistryForInspection(
    buildPluginRuntimeLoadOptions(params.loadContext, {
      onlyPluginIds: [...selected.keys()].toSorted(),
      toolDiscovery: true,
      runtimeSideEffects: false,
      ...(params.scopes.some((scope) => scope.allowGatewaySubagentBinding)
        ? { runtimeOptions: { allowGatewaySubagentBinding: true } }
        : {}),
    }),
  );
  try {
    setPluginRuntimeLoadContext(acquisition.registry, params.loadContext);
    return createPluginToolInspection(acquisition, selected);
  } catch (error) {
    try {
      await acquisition.release();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Plugin tool inspection setup and cleanup failed",
        { cause: cleanupError },
      );
    }
    throw error;
  }
}

export type PluginToolRegistryAcquisition = {
  registry?: PluginRegistry;
  resolveTools: () => AnyAgentTool[];
  release: () => Promise<void>;
};

/** The serving owner retains this view before invoking factories or applying tool policy. */
export async function acquireStandalonePluginToolRegistry(
  params: Omit<PluginToolResolutionParams, "runtimeRegistry">,
): Promise<PluginToolRegistryAcquisition> {
  const loadState = resolvePluginToolLoadState(params);
  if (!loadState || loadState.onlyPluginIds.length === 0) {
    return { resolveTools: () => [], release: async () => {} };
  }
  const acquisition = await acquirePluginRegistryForInspection(loadState.loadOptions);
  const hasAuthority = capturePluginLifecycleAuthority(acquisition.registry, undefined, {
    scopedRuntime: true,
  });
  return {
    ...acquisition,
    resolveTools: () => {
      if (!hasAuthority?.()) {
        throw new Error("Plugin tool registry has been released");
      }
      return resolvePluginToolsSynchronously(
        resolvePluginToolsFromRegistry(
          {
            ...params,
            preparedRuntime: {
              loadContext: loadState.context,
              metadataSnapshot: loadState.snapshot,
              registry: acquisition.registry,
            },
          },
          loadState,
        ),
      );
    },
  };
}

export function resolvePluginTools(params: PluginToolResolutionParams): AnyAgentTool[] {
  return resolvePluginToolsSynchronously(resolvePluginToolsSteps(params));
}

function resolvePluginToolsSynchronously(steps: Generator<Promise<void>, AnyAgentTool[], void>) {
  const step = steps.next();
  if (!step.done) {
    void step.value.catch(() => {});
    throw new Error("Workspace preparation is pending; use asynchronous tool construction.");
  }
  return step.value;
}

export function* resolvePluginToolsSteps(
  params: PluginToolResolutionParams,
): Generator<Promise<void>, AnyAgentTool[], void> {
  const loadState = resolvePluginToolLoadState(params);
  return loadState && loadState.onlyPluginIds.length > 0
    ? yield* resolvePluginToolsFromRegistry(params, loadState)
    : [];
}

function* resolvePluginToolsFromRegistry(
  params: PluginToolResolutionParams,
  loadState: PluginToolLoadState,
): Generator<Promise<void>, AnyAgentTool[], void> {
  const {
    context,
    env,
    onlyPluginIds,
    allowlist,
    constructionCap,
    neededNamesByPlugin,
    policyGroupWitnessPluginIds,
    snapshot,
  } = loadState;
  const workspace = captureAgentWorkspaceReadiness(params.context.sessionKey);
  const tools: AnyAgentTool[] = [];
  const existing = params.existingToolNames ?? new Set<string>();
  const existingNormalized = new Set(Array.from(existing, (tool) => normalizeToolPolicyName(tool)));
  // Tracks which plugin registered each tool name so the plugin-id conflict
  // guard below cannot fire against the plugin's own tools (a plugin may
  // register several tools, one of which shares the plugin id, e.g. canvas).
  const pluginToolOwnersByName = new Map<string, string>();
  const denylist = normalizeDenylist(params.toolDenylist);
  const clientCaps = new Set(params.clientCaps ?? []);
  const preparedRegistry =
    context === params.preparedRuntime?.loadContext ? params.preparedRuntime.registry : undefined;
  const runtimeRegistry =
    (context === params.preparedRuntime?.loadContext ? preparedRegistry : params.runtimeRegistry) ??
    getLoadedRuntimePluginRegistry({ workspaceDir: context.workspaceDir });
  const inspection = runtimeRegistry && inspectionToolOwners.get(runtimeRegistry);
  inspection?.assertCurrent();
  // A supplied generation keeps its covered owners even when another plugin must
  // load. Registry caching owns reuse; every assembly calls current-context factories.
  const owners = new Map<string, { registry: PluginRegistry; tools: PluginToolRegistration[] }>();
  const runtimeFacts = runtimeRegistry
    ? preparePluginToolRegistry(runtimeRegistry, snapshot)
    : undefined;
  for (const pluginId of onlyPluginIds) {
    const record = runtimeFacts?.findOwner(pluginId);
    const instance = record && getPluginInstance(record);
    if (
      runtimeRegistry &&
      instance &&
      (instance.toolRegistrationComplete || runtimeFacts?.registrations.has(pluginId))
    ) {
      owners.set(pluginId, {
        registry: runtimeRegistry,
        tools: runtimeFacts?.registrations.get(pluginId) ?? [],
      });
    }
  }
  // A prepared generation already decided disabled and failed owners; reloading them would only
  // repeat that outcome synchronously on the caller's thread.
  const settledPreparedOutcomes = preparedRegistry ? runtimeFacts?.settledOutcomes : undefined;
  // Failed registrations are settled facts of this inspection, not new cold-load requests.
  const missingPluginIds = onlyPluginIds.filter(
    (pluginId) =>
      !owners.has(pluginId) &&
      !settledPreparedOutcomes?.has(pluginId) &&
      !samePluginToolSource(inspection?.manifests.get(pluginId), snapshot.byPluginId.get(pluginId)),
  );
  if (missingPluginIds.length > 0) {
    const registry = loadPluginRegistryHandle({
      ...loadState.loadOptions,
      onlyPluginIds: missingPluginIds,
    });
    const registrations = preparePluginToolRegistry(registry, snapshot).registrations;
    for (const pluginId of missingPluginIds) {
      owners.set(pluginId, { registry, tools: registrations.get(pluginId) ?? [] });
    }
  }
  const blockedPlugins = new Set<string>();
  const factories = createPluginToolFactoryResolver((message) => context.logger.error(message));

  // Loader manifest order owns duplicate precedence, independent of retained instances.
  const orderedManifests = loadState.loadOptions.manifestRegistry?.plugins ?? snapshot.plugins;
  for (const { id: pluginId } of orderedManifests) {
    const owner = owners.get(pluginId);
    if (!owner) {
      continue;
    }
    owners.delete(pluginId);
    const { registry, tools: registrations } = owner;
    let trustedLocalMediaNames: Set<string> | undefined;
    const reportError = (entry: PluginToolRegistration, message: string) => {
      context.logger.error(message);
      recordToolDiagnostic(registry, {
        level: "error",
        pluginId: entry.pluginId,
        source: entry.source,
        message,
      });
    };
    if (registrations.length === 0) {
      recordToolDiagnostic(registry, {
        level: "warn",
        pluginId,
        source: "plugin-tools",
        message: `plugin tool registry did not include selected plugin tools after cold load (${pluginId})`,
      });
    }
    for (const entry of registrations) {
      if (denylistBlocksPlugin({ pluginId: entry.pluginId, denylist })) {
        continue;
      }
      if (blockedPlugins.has(entry.pluginId)) {
        continue;
      }
      const pluginIdKey = normalizeToolPolicyName(entry.pluginId);
      // A name owned by this same plugin (e.g. the canvas plugin's own `canvas`
      // tool registered by an earlier entry) is not a conflict; only core names
      // and other plugins' tools shadow the plugin id.
      if (
        existingNormalized.has(pluginIdKey) &&
        pluginToolOwnersByName.get(pluginIdKey) !== entry.pluginId
      ) {
        const message = `plugin id conflicts with core tool name (${entry.pluginId})`;
        if (!params.suppressNameConflicts) {
          reportError(entry, message);
        }
        blockedPlugins.add(entry.pluginId);
        continue;
      }
      const manifestPlugin = snapshot.byPluginId.get(entry.pluginId);
      const declaredNames = entry.names;
      const availabilityNames =
        declaredNames.length > 0 ? declaredNames : Array.from(entry.declaredNames ?? []);
      const allowlistNames = manifestPlugin
        ? availabilityNames
            .filter((toolName) =>
              hasManifestToolAvailability({
                plugin: manifestPlugin,
                toolNames: [toolName],
                config: params.context.runtimeConfig ?? context.config,
                env,
                hasAuthForProvider: params.hasAuthForProvider,
              }),
            )
            .filter((toolName) => !denylistBlocksName(toolName, denylist))
        : declaredNames;
      if (manifestPlugin && availabilityNames.length > 0 && allowlistNames.length === 0) {
        continue;
      }
      const matchesAllowlist =
        (!entry.optional && allowlist.includesDefaults) ||
        (allowlist.size > 0 &&
          (allowlistNames.length === 0 ||
            allowlistNames.some((name) => allowlist.allowsTool(entry.pluginId, name))));
      const selectedManifestToolNames =
        manifestPlugin && availabilityNames.length > 0
          ? new Set(allowlistNames.map((name) => normalizeToolPolicyName(name)))
          : undefined;
      const manifestContractToolNames =
        manifestPlugin && availabilityNames.length > 0
          ? new Set(availabilityNames.map((name) => normalizeToolPolicyName(name)))
          : undefined;
      const neededNames = neededNamesByPlugin.get(entry.pluginId);
      // A factory may emit any tool declared by the plugin manifest contract, not
      // only the names listed on `entry.names`. Check the full manifest contract
      // when pruning factories and enforce the exact cap on the returned tools.
      const capCandidateNames =
        entry.declaredNames && entry.declaredNames.size > 0
          ? Array.from(entry.declaredNames)
          : manifestPlugin?.contracts?.tools?.length
            ? manifestPlugin.contracts.tools
            : undefined;
      const matchesConstructionCap =
        !constructionCap ||
        ((!constructionCap.isEmpty || (neededNames?.size ?? 0) > 0) &&
          (!capCandidateNames ||
            capCandidateNames.some((name) => {
              const normalized = normalizeToolPolicyName(name);
              return (
                !denylistBlocksName(name, denylist) &&
                (!(entry.optional || manifestPlugin?.toolMetadata?.[name]?.optional === true) ||
                  allowlist.allowsTool(entry.pluginId, name)) &&
                !(
                  selectedManifestToolNames &&
                  manifestContractToolNames?.has(normalized) &&
                  !selectedManifestToolNames.has(normalized)
                ) &&
                (!manifestPlugin ||
                  hasManifestToolAvailability({
                    plugin: manifestPlugin,
                    toolNames: [name],
                    config: params.context.runtimeConfig ?? context.config,
                    env,
                    hasAuthForProvider: params.hasAuthForProvider,
                  })) &&
                (constructionCap.allowsTool(entry.pluginId, name) ||
                  neededNames?.has(normalized) === true)
              );
            })));
      if (!matchesAllowlist || !matchesConstructionCap) {
        continue;
      }
      const restrictConversationRead =
        normalizeConversationReadInvocationOrigin(params.context.conversationReadOrigin) !==
          "direct-operator" &&
        !isBundledConversationReadToolRegistration({ entry, manifestPlugin });
      if (
        restrictConversationRead &&
        registrationIncludesHostRestrictedConversationReadTool(entry)
      ) {
        continue;
      }
      const factoryContext = createPluginToolFactoryContext({
        entry,
        registry: owner.registry,
        context: params.context,
        assertInvocationCurrent: params.assertInvocationCurrent,
        bindExecutionCapabilities: params.bindExecutionCapabilities,
      });
      // Catalog discovery may construct tools without an admitted run; their V2 execution stays fenced.
      params.assertInvocationCurrent?.();
      if (
        workspace &&
        entry.workspaceAccess !== false &&
        entry.workspaceAccess !== "execute" &&
        !workspace.isReady?.()
      ) {
        workspace.assertCurrent();
        yield workspace.waitUntilReady();
        workspace.assertCurrent();
        factoryContext.assertInvocationCurrent?.();
      }
      const factoryResult = factories.resolve(entry, factoryContext, declaredNames);
      if (factoryResult.failed) {
        continue;
      }
      const { resolved } = factoryResult;
      if (!resolved) {
        if (declaredNames.length > 0) {
          context.logger.debug?.(
            `plugin tool factory returned null (${entry.pluginId}): [${declaredNames.join(", ")}]`,
          );
        }
        continue;
      }
      for (const toolRaw of Array.isArray(resolved) ? resolved : [resolved]) {
        let rawName: unknown;
        try {
          rawName = isRecord(toolRaw) ? toolRaw.name : undefined;
        } catch (error) {
          reportError(
            entry,
            `plugin tool is malformed (${entry.pluginId}): ${formatErrorMessage(error)}`,
          );
          continue;
        }
        const name = typeof rawName === "string" ? rawName : "";
        const toolName = name.trim();
        const normalizedToolName = normalizeToolPolicyName(name);
        if (
          manifestPlugin &&
          ((manifestPlugin.toolMetadata?.[toolName]?.optional === true &&
            !allowlist.allowsTool(entry.pluginId, toolName)) ||
            (selectedManifestToolNames &&
              manifestContractToolNames?.has(normalizedToolName) &&
              !selectedManifestToolNames.has(normalizedToolName)) ||
            !hasManifestToolAvailability({
              plugin: manifestPlugin,
              toolNames: [toolName],
              config: params.context.runtimeConfig ?? context.config,
              env,
              hasAuthForProvider: params.hasAuthForProvider,
            }))
        ) {
          continue;
        }
        if (
          denylistBlocksName(toolName, denylist) ||
          (entry.optional && !allowlist.allowsTool(entry.pluginId, toolName)) ||
          // Factories may return other declared tools, so check the actual name as well.
          (restrictConversationRead &&
            isHostRestrictedConversationReadTool({ pluginId: entry.pluginId, toolName }))
        ) {
          continue;
        }
        let inspected: { tool: AnyAgentTool } | { error: string };
        try {
          if (!isRecord(toolRaw)) {
            inspected = { error: "tool must be an object" };
          } else {
            const requiredClientCaps = toolRaw.requiredClientCaps;
            const validCaps = isStringArray(requiredClientCaps);
            if (
              validCaps &&
              requiredClientCaps.some((requiredCap) => !clientCaps.has(requiredCap))
            ) {
              continue;
            }
            const error = !toolName
              ? "missing non-empty name"
              : typeof toolRaw.execute !== "function"
                ? `${toolName} missing execute function`
                : !isRecord(toolRaw.parameters)
                  ? `${toolName} missing parameters object`
                  : requiredClientCaps !== undefined && !validCaps
                    ? `${toolName} requiredClientCaps must be an array of strings`
                    : undefined;
            inspected = error
              ? { error }
              : {
                  tool: bindPluginToolCallbacks(
                    entry,
                    owner.registry,
                    toolRaw as AnyAgentTool,
                    factoryContext.assertInvocationCurrent,
                    factoryContext.memoryAudience,
                    factoryContext.runId,
                    manifestPlugin?.toolMetadata?.[name]?.readOnlyActions,
                  ),
                };
          }
        } catch (error) {
          inspected = { error: formatErrorMessage(error) };
        }
        if ("error" in inspected) {
          reportError(entry, `plugin tool is malformed (${entry.pluginId}): ${inspected.error}`);
          continue;
        }
        const tool = inspected.tool;
        if (entry.declaredNames && !entry.declaredNames.has(toolName)) {
          const message = `plugin tool is undeclared (${entry.pluginId}): ${toolName}`;
          reportError(entry, message);
          continue;
        }
        if (existingNormalized.has(normalizedToolName)) {
          const message = `plugin tool name conflict (${entry.pluginId}): ${name}`;
          if (!params.suppressNameConflicts) {
            reportError(entry, message);
          }
          continue;
        }
        existing.add(name);
        existingNormalized.add(normalizedToolName);
        pluginToolOwnersByName.set(normalizedToolName, entry.pluginId);
        // Collision ownership is recorded above before applying the construction
        // cap so earlier plugins still shadow later plugins and paired nodes
        // exactly as in uncapped resolution.
        if (
          constructionCap &&
          !constructionCap.allowsTool(entry.pluginId, toolName) &&
          !policyGroupWitnessPluginIds.has(entry.pluginId)
        ) {
          continue;
        }
        const metadata = manifestPlugin?.toolMetadata?.[name];
        setPluginToolMeta(tool, {
          pluginId: entry.pluginId,
          ...(manifestPlugin?.kind ? { kind: manifestPlugin.kind } : {}),
          optional: entry.optional || metadata?.optional === true,
          workspaceAccess: entry.workspaceAccess ?? true,
          replaySafe: metadata?.replaySafe === true,
          sideEffecting: metadata?.sideEffecting === true,
          trustedLocalMedia:
            manifestPlugin?.origin === "bundled" &&
            (trustedLocalMediaNames ??= new Set(manifestPlugin.contracts?.tools)).has(name),
        });
        tools.push(tool);
      }
    }
  }

  factories.report();

  return tools;
}
