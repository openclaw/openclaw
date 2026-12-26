import { AsyncLocalStorage } from "node:async_hooks";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizePluginsConfig, resolveEffectivePluginActivationState } from "./config-state.js";
import { wrapCurrentPluginInstance } from "./plugin-instance-scope.js";
import type {
  MemoryBackendRegistration,
  MemoryCorpusSupplement,
  MemoryCorpusSupplementRegistration,
  MemoryFlushFilePlanDraft,
  MemoryFlushToolsPlan,
  MemoryPluginCapability,
  MemoryPluginCapabilityRegistration,
  MemoryProviderFlushPlanResolver,
  MemoryPluginPublicArtifact,
  MemoryPluginRuntime,
  MemoryPromptPreparationRegistration,
  MemoryPromptSectionBuilder,
  MemoryPromptSectionParams,
  MemoryPromptSectionPreparer,
  PreparedMemoryPromptSection,
} from "./registry-contribution-types.js";
import type { PluginRegistry } from "./registry-types.js";
import {
  getActivePluginRegistry,
  getPluginRegistryForContext,
  getPluginRegistrationContext,
  requireActivePluginRegistry,
  resolveDirectPluginRegistrationOwner,
} from "./runtime.js";

const log = createSubsystemLogger("plugins/memory-state");

export type {
  MemoryCorpusSearchResult,
  MemoryCorpusSupplement,
  MemoryFlushFilePlanDraft,
  MemoryFlushPlan,
  MemoryFlushPlanResolver,
  MemoryFlushToolsPlan,
  MemoryPluginCapability,
  MemoryPluginPublicArtifact,
  MemoryPluginPublicArtifactsProvider,
  MemoryProviderFlushPlanResolver,
  MemoryPluginRuntime,
  MemoryPromptSectionBuilder,
  MemoryPromptSectionParams,
  PreparedMemoryPromptSection,
  RegisteredMemorySearchManager,
} from "./registry-contribution-types.js";

type MemoryFlushPlanSource = {
  resolve: MemoryProviderFlushPlanResolver;
  pluginId: string;
};

type ResolvedMemoryCapabilityRegistration = MemoryPluginCapabilityRegistration & {
  flushPlanSource?: MemoryFlushPlanSource;
};

function ownFlushPlanSource(
  registration: MemoryPluginCapabilityRegistration,
): MemoryFlushPlanSource | undefined {
  const resolve =
    registration.capability.providerFlushPlanResolver ?? registration.capability.flushPlanResolver;
  return resolve ? { resolve, pluginId: registration.pluginId } : undefined;
}

function flushPlanSourceOf(
  registration: MemoryPluginCapabilityRegistration | ResolvedMemoryCapabilityRegistration,
): MemoryFlushPlanSource | undefined {
  return "flushPlanSource" in registration
    ? registration.flushPlanSource
    : ownFlushPlanSource(registration);
}

export function resolveMemoryCapabilityRegistration(
  registrations: readonly MemoryPluginCapabilityRegistration[],
): ResolvedMemoryCapabilityRegistration | undefined {
  let effective: ResolvedMemoryCapabilityRegistration | undefined;
  for (const registration of registrations) {
    const existing = effective;
    if (!existing) {
      const flushPlanSource = ownFlushPlanSource(registration);
      effective = { ...registration, ...(flushPlanSource ? { flushPlanSource } : {}) };
      continue;
    }
    const existingOwnsSlot = existing.memorySlotSelected === true;
    const registrationOwnsSlot = registration.memorySlotSelected === true;
    if (existingOwnsSlot !== registrationOwnsSlot) {
      const owner = existingOwnsSlot ? existing : registration;
      const contributor = existingOwnsSlot ? registration : existing;
      const flushPlanSource = flushPlanSourceOf(owner) ?? flushPlanSourceOf(contributor);
      effective = {
        pluginId: owner.pluginId,
        capability: {
          ...contributor.capability,
          ...owner.capability,
        },
        memorySlotSelected: true,
        ...(flushPlanSource ? { flushPlanSource } : {}),
      };
      continue;
    }
    const preserveExisting =
      Boolean(registration.capability.publicArtifacts) &&
      !registration.capability.promptBuilder &&
      !registration.capability.workspacePromptBuilder &&
      !registration.capability.flushPlanResolver &&
      !registration.capability.providerFlushPlanResolver &&
      !registration.capability.runtime &&
      !registration.capability.providerRuntime;
    const flushPlanSource =
      ownFlushPlanSource(registration) ?? (preserveExisting ? existing.flushPlanSource : undefined);
    effective = {
      pluginId: registration.pluginId,
      capability: {
        ...(preserveExisting ? existing.capability : {}),
        ...registration.capability,
      },
      memorySlotSelected: registration.memorySlotSelected,
      ...(flushPlanSource ? { flushPlanSource } : {}),
    };
  }
  return effective;
}

const getMemoryCapability = () =>
  resolveMemoryCapabilityRegistration(getPluginRegistryForContext()?.memoryCapabilities ?? []);

const preparedMemoryPromptSections = new WeakSet<PreparedMemoryPromptSection>();
const activePreparedMemoryPromptSection = new AsyncLocalStorage<PreparedMemoryPromptSection>();

export function registerMemoryCorpusSupplement(
  requestedPluginId: string,
  supplement: MemoryCorpusSupplement,
): void {
  const pluginId = resolveDirectPluginRegistrationOwner(requestedPluginId) ?? requestedPluginId;
  const registry = requireActivePluginRegistry();
  registry.memoryCorpusSupplements = registry.memoryCorpusSupplements
    .filter((registration) => registration.pluginId !== pluginId)
    .concat({ pluginId, supplement: wrapCurrentPluginInstance(supplement) });
}

export function registerMemoryCapability(
  requestedPluginId: string,
  capability: MemoryPluginCapability,
): void {
  const registrar = getPluginRegistrationContext()?.registerMemoryCapability;
  if (registrar) {
    registrar(capability);
    return;
  }
  const pluginId = resolveDirectPluginRegistrationOwner(requestedPluginId) ?? requestedPluginId;
  const registry = requireActivePluginRegistry();
  registry.memoryCapabilities.push({ pluginId, capability: wrapCurrentPluginInstance(capability) });
}

export function getMemoryCapabilityRegistration(): MemoryPluginCapabilityRegistration | undefined {
  const capability = getMemoryCapability();
  return capability
    ? {
        pluginId: capability.pluginId,
        capability: { ...capability.capability },
      }
    : undefined;
}

export function listMemoryCorpusSupplements(): MemoryCorpusSupplementRegistration[] {
  return [...requireActivePluginRegistry().memoryCorpusSupplements];
}

function adoptEligibleRuntimeMemoryRegistrations<T extends { pluginId: string }>(
  target: T[],
  runtime: readonly T[],
  canAdopt: (pluginId: string) => boolean,
): T[] {
  const pluginIds = new Set(target.map((registration) => registration.pluginId));
  let adopted: T[] | undefined;
  for (const registration of runtime) {
    if (pluginIds.has(registration.pluginId) || !canAdopt(registration.pluginId)) {
      continue;
    }
    (adopted ??= [...target]).push(registration);
    pluginIds.add(registration.pluginId);
  }
  return adopted ?? target;
}

export function adoptRuntimeMemoryRegistrations(
  targetRegistry: PluginRegistry,
  runtimeRegistry: PluginRegistry,
  config: OpenClawConfig,
): PluginRegistry {
  const normalizedConfig = normalizePluginsConfig(config.plugins);
  const canAdopt = (pluginId: string) => {
    const targetOwner = targetRegistry.plugins.find((plugin) => plugin.id === pluginId);
    const runtimeOwner = runtimeRegistry.plugins.find((plugin) => plugin.id === pluginId);
    return (
      runtimeOwner?.status === "loaded" &&
      resolveEffectivePluginActivationState({
        id: runtimeOwner.id,
        origin: runtimeOwner.origin,
        config: normalizedConfig,
        rootConfig: config,
        enabledByDefault: runtimeOwner.activationSource === "default",
      }).enabled &&
      (!targetOwner ||
        (targetOwner.status === "loaded" && targetOwner.source === runtimeOwner.source))
    );
  };
  const memoryCorpusSupplements = adoptEligibleRuntimeMemoryRegistrations(
    targetRegistry.memoryCorpusSupplements,
    runtimeRegistry.memoryCorpusSupplements,
    canAdopt,
  );
  const memoryPromptPreparations = adoptEligibleRuntimeMemoryRegistrations(
    targetRegistry.memoryPromptPreparations,
    runtimeRegistry.memoryPromptPreparations,
    canAdopt,
  );
  const memoryPromptSupplements = adoptEligibleRuntimeMemoryRegistrations(
    targetRegistry.memoryPromptSupplements,
    runtimeRegistry.memoryPromptSupplements,
    canAdopt,
  );
  return memoryCorpusSupplements === targetRegistry.memoryCorpusSupplements &&
    memoryPromptPreparations === targetRegistry.memoryPromptPreparations &&
    memoryPromptSupplements === targetRegistry.memoryPromptSupplements
    ? targetRegistry
    : {
        ...targetRegistry,
        memoryCorpusSupplements,
        memoryPromptPreparations,
        memoryPromptSupplements,
      };
}
export function registerMemoryPromptSupplement(
  requestedPluginId: string,
  builder: MemoryPromptSectionBuilder,
): void {
  const pluginId = resolveDirectPluginRegistrationOwner(requestedPluginId) ?? requestedPluginId;
  const registry = requireActivePluginRegistry();
  registry.memoryPromptSupplements = registry.memoryPromptSupplements
    .filter((registration) => registration.pluginId !== pluginId)
    .concat({ pluginId, builder: wrapCurrentPluginInstance(builder) });
}

export function registerMemoryPromptPreparation(
  requestedPluginId: string,
  prepare: MemoryPromptSectionPreparer,
): void {
  const pluginId = resolveDirectPluginRegistrationOwner(requestedPluginId) ?? requestedPluginId;
  const registry = requireActivePluginRegistry();
  registry.memoryPromptPreparations = registry.memoryPromptPreparations
    .filter((registration) => registration.pluginId !== pluginId)
    .concat({ pluginId, prepare: wrapCurrentPluginInstance(prepare) });
}

function buildSynchronousMemoryPromptSection(params: MemoryPromptSectionParams): {
  primary: string[];
  supplements: Array<{ pluginId: string; lines: string[] }>;
} {
  const registry = requireActivePluginRegistry();
  const primary = filterStringEntries(
    resolveMemoryCapabilityRegistration(registry.memoryCapabilities)?.capability.promptBuilder?.(
      params,
    ) ?? [],
  );
  const supplements = registry.memoryPromptSupplements
    .toSorted((left, right) => left.pluginId.localeCompare(right.pluginId))
    .map((registration) => ({
      pluginId: registration.pluginId,
      lines: filterStringEntries(registration.builder(params)),
    }));
  return { primary, supplements };
}

function cloneMemoryPromptSectionParams(
  params: MemoryPromptSectionParams,
): MemoryPromptSectionParams {
  return {
    availableTools: new Set(params.availableTools),
    citationsMode: params.citationsMode,
    agentId: params.agentId,
    agentSessionKey: params.agentSessionKey,
    sandboxed: params.sandboxed,
    projectKey: params.projectKey,
  };
}

function snapshotMemoryPromptContext(
  params: MemoryPromptSectionParams,
): PreparedMemoryPromptSection["context"] {
  return Object.freeze({
    // oxlint-disable-next-line unicorn/no-array-sort -- The spread already owns this array.
    availableTools: Object.freeze([...params.availableTools].sort()),
    citationsMode: params.citationsMode,
    agentId: params.agentId,
    agentSessionKey: params.agentSessionKey,
    sandboxed: params.sandboxed === true,
    projectKey: params.projectKey,
  });
}

function preparedMemoryPromptContextMatches(
  prepared: PreparedMemoryPromptSection,
  params: MemoryPromptSectionParams,
): boolean {
  return (
    prepared.context.citationsMode === params.citationsMode &&
    prepared.context.agentId === params.agentId &&
    prepared.context.agentSessionKey === params.agentSessionKey &&
    prepared.context.sandboxed === (params.sandboxed === true) &&
    prepared.context.projectKey === params.projectKey &&
    prepared.context.availableTools.length === params.availableTools.size &&
    prepared.context.availableTools.every((tool) => params.availableTools.has(tool))
  );
}

export async function prepareMemoryPromptSection(
  params: MemoryPromptSectionParams,
): Promise<PreparedMemoryPromptSection> {
  const runParams = cloneMemoryPromptSectionParams(params);
  const context = snapshotMemoryPromptContext(runParams);
  const synchronous = buildSynchronousMemoryPromptSection(
    cloneMemoryPromptSectionParams(runParams),
  );
  const preparedSupplements = await Promise.all(
    requireActivePluginRegistry().memoryPromptPreparations.map(async (registration) => ({
      pluginId: registration.pluginId,
      lines: filterStringEntries(
        await registration.prepare(cloneMemoryPromptSectionParams(runParams)),
      ),
    })),
  );
  const lines = Object.freeze([
    ...synchronous.primary,
    ...[...synchronous.supplements, ...preparedSupplements]
      // oxlint-disable-next-line unicorn/no-array-sort -- Sort the fresh merged array without copying it again.
      .sort((left, right) => left.pluginId.localeCompare(right.pluginId))
      .flatMap((registration) => registration.lines),
  ]);
  const prepared = Object.freeze({
    context,
    lines,
  });
  preparedMemoryPromptSections.add(prepared);
  return prepared;
}

export async function runWithPreparedMemoryPromptSection<T>(
  params: MemoryPromptSectionParams,
  run: () => Promise<T>,
  cache?: { section?: PreparedMemoryPromptSection },
): Promise<T> {
  const previous = cache?.section;
  const prepared =
    previous && preparedMemoryPromptContextMatches(previous, params)
      ? previous
      : await prepareMemoryPromptSection(params);
  if (cache) {
    cache.section = prepared;
  }
  return activePreparedMemoryPromptSection.run(prepared, run);
}

export function getActivePreparedMemoryPromptSection(): PreparedMemoryPromptSection | undefined {
  return activePreparedMemoryPromptSection.getStore();
}

export function buildWorkspaceMemoryPromptSection(params: MemoryPromptSectionParams): string[] {
  return filterStringEntries(
    getMemoryCapability()?.capability.workspacePromptBuilder?.(params) ?? [],
  );
}

export function buildMemoryPromptSection(
  params: MemoryPromptSectionParams,
  prepared?: PreparedMemoryPromptSection,
): string[] {
  if (prepared) {
    if (
      !preparedMemoryPromptSections.has(prepared) ||
      !preparedMemoryPromptContextMatches(prepared, params)
    ) {
      throw new Error("prepared memory prompt section does not match the current run");
    }
    return [...prepared.lines];
  }
  const synchronous = buildSynchronousMemoryPromptSection(params);
  return [...synchronous.primary, ...synchronous.supplements.flatMap((entry) => entry.lines)];
}

export function listMemoryPromptPreparations(): MemoryPromptPreparationRegistration[] {
  return [...requireActivePluginRegistry().memoryPromptPreparations];
}
export function resolveMemoryFlushPlan(params: {
  cfg?: OpenClawConfig;
  nowMs?: number;
  contextWindowTokens?: number;
}): MemoryFlushPlanResolution | null {
  const registration = getMemoryCapability();
  const source = registration?.flushPlanSource;
  if (!registration || !source) {
    return null;
  }
  const plan = source.resolve(params);
  if (!plan) {
    return null;
  }
  return {
    plan,
    pluginId: source.pluginId,
    selectedSlotOwner:
      registration.memorySlotSelected === true && source.pluginId === registration.pluginId,
  };
}

export function isMemoryFlushPlanNativeProviderOwned(): boolean {
  const registration = getMemoryCapability();
  return Boolean(
    registration?.flushPlanSource &&
    registration.capability.providerRuntime &&
    registration.memorySlotSelected === true &&
    registration.flushPlanSource.pluginId === registration.pluginId,
  );
}

export type MemoryFlushPlanResolution = {
  plan: MemoryFlushFilePlanDraft | MemoryFlushToolsPlan;
  pluginId: string;
  selectedSlotOwner: boolean;
};
export function getMemoryRuntime(): MemoryPluginRuntime | undefined {
  return getMemoryCapability()?.capability.runtime;
}

export function getMemoryProviderRuntime() {
  return getMemoryCapability()?.capability.providerRuntime;
}

export function listMemoryBackendRegistrations(): readonly MemoryBackendRegistration[] {
  return getPluginRegistryForContext()?.memoryBackends ?? [];
}

let standaloneMemoryManagerActive = false;
let standaloneMemoryOwner: { pluginId: string; native: boolean } | undefined;

export function setStandaloneMemoryOwner(
  owner: { pluginId: string; native: boolean } | undefined,
): void {
  standaloneMemoryOwner = owner;
}

export function resolveLoadedMemoryProviderKind(
  cfg: OpenClawConfig,
): "native" | "legacy" | undefined {
  const current = getMemoryCapability()?.capability;
  if (current?.providerRuntime || current?.runtime) {
    return current.providerRuntime ? "native" : "legacy";
  }
  const plugins = normalizePluginsConfig(cfg.plugins);
  const slotPluginId = plugins.enabled ? plugins.slots.memory : undefined;
  if (!slotPluginId) {
    return undefined;
  }
  const processOwner = resolveMemoryCapabilityRegistration(
    getActivePluginRegistry()?.memoryCapabilities ?? [],
  );
  if (
    processOwner?.pluginId === slotPluginId &&
    (processOwner.capability.providerRuntime || processOwner.capability.runtime)
  ) {
    return processOwner.capability.providerRuntime ? "native" : "legacy";
  }
  if (standaloneMemoryOwner?.pluginId === slotPluginId) {
    return standaloneMemoryOwner.native ? "native" : "legacy";
  }
  return undefined;
}

export function setStandaloneMemoryManagerActive(active: boolean): void {
  standaloneMemoryManagerActive = active;
}

export function hasMemoryRuntime(): boolean {
  return (
    standaloneMemoryManagerActive ||
    getMemoryRuntime() !== undefined ||
    getMemoryProviderRuntime() !== undefined
  );
}

function cloneMemoryPublicArtifact(
  artifact: MemoryPluginPublicArtifact,
): MemoryPluginPublicArtifact {
  const agentIds = Array.isArray(artifact.agentIds) ? artifact.agentIds : [];
  return {
    ...artifact,
    agentIds: [...agentIds],
  };
}

function isValidMemoryPublicArtifact(
  artifact: MemoryPluginPublicArtifact | null | undefined,
): artifact is MemoryPluginPublicArtifact {
  return (
    typeof artifact?.kind === "string" &&
    typeof artifact.workspaceDir === "string" &&
    typeof artifact.relativePath === "string" &&
    typeof artifact.absolutePath === "string" &&
    typeof artifact.contentType === "string"
  );
}

export async function listActiveMemoryPublicArtifacts(params: {
  cfg: OpenClawConfig;
}): Promise<MemoryPluginPublicArtifact[]> {
  const capability = getMemoryCapability();
  const pluginId = capability?.pluginId;
  const listed = (await capability?.capability.publicArtifacts?.listArtifacts(params)) ?? [];
  if (!Array.isArray(listed)) {
    log.warn(`ignoring public memory artifacts from plugin "${pluginId}": not an array`);
    return [];
  }
  const artifacts = listed.filter(isValidMemoryPublicArtifact);
  if (artifacts.length < listed.length) {
    log.warn(
      `ignoring ${listed.length - artifacts.length} malformed public memory artifact(s) from plugin "${pluginId}": artifacts must include string kind, workspaceDir, relativePath, absolutePath, and contentType`,
    );
  }
  return artifacts
    .map(cloneMemoryPublicArtifact)
    .toSorted(
      (left, right) =>
        left.workspaceDir.localeCompare(right.workspaceDir) ||
        left.relativePath.localeCompare(right.relativePath) ||
        left.kind.localeCompare(right.kind) ||
        left.contentType.localeCompare(right.contentType) ||
        left.agentIds.join("\0").localeCompare(right.agentIds.join("\0")) ||
        left.absolutePath.localeCompare(right.absolutePath),
    );
}

export function clearMemoryPluginState(): void {
  const registry = requireActivePluginRegistry();
  registry.memoryCapabilities = [];
  registry.memoryCorpusSupplements = [];
  registry.memoryTranscriptReaders = [];
  registry.memoryPromptPreparations = [];
  registry.memoryPromptSupplements = [];
}
