import { isDeepStrictEqual } from "node:util";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { createRuntimeConfigReader, hashRuntimeConfigValue } from "../config/runtime-snapshot.js";
import { createAbortError, racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { withPluginMetadataSnapshotScope } from "../plugins/current-plugin-metadata-snapshot.js";
import { resolvePluginMetadataSnapshotAsync } from "../plugins/plugin-metadata-snapshot.js";
import { runOutsidePluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { isReservedSystemAgentId } from "../system-agent/agent-id.js";
import { resolveDefaultAgentId } from "./agent-scope-config.js";
import { prepareSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.async.js";
import { getPreparedSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.js";
import { findModelInCatalog } from "./model-catalog-lookup.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { resolveDefaultModelForAgent } from "./model-selection-config.js";
import { assertPreparedModelRuntimeAdmissionCanWait } from "./prepared-model-runtime-admission.js";
import {
  getPreparedModelFullCatalogAuth,
  getPreparedModelRuntimeAuthStore,
  getPreparedModelRuntimePolicyConfigReader,
} from "./prepared-model-runtime-auth.js";
import {
  getPreparedModelRuntimeBorrowedSnapshot,
  getPreparedModelRuntimePluginGeneration,
  runOutsidePreparedModelRuntimePluginGenerationScope,
} from "./prepared-model-runtime-generation-scope.js";
import {
  capturePreparedModelRuntimeCatalog,
  withPreparedModelRuntimePolicyConfig,
} from "./prepared-model-runtime.capture.js";
import { isPreparedModelRuntimeMissingOwnerError } from "./prepared-model-runtime.errors.js";
import {
  PreparedModelRuntimeOwnerNotPublishedError,
  PreparedModelRuntimePublicationSupersededError,
  ownerKey,
  normalizePreparedModelRuntimeInput,
  preparedModelRuntimeConfigsMatch,
  publishModelRuntimeSnapshot,
  rebindInputToCommittedConfiguredOwner,
  resolveConfiguredOwner,
  resolveInventoryInput,
  type PreparedModelRuntimeInput,
  type PreparedModelRuntimeLease,
  type PreparedModelRuntimeOwner,
  type PreparedModelRuntimeReplacement,
  type PreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.owner.js";
import {
  bindPreparedPluginGenerationConfiguredBase,
  getPreparedPluginGenerationConfiguredBase,
  preparedPluginGenerationReusesBase,
  preparedPluginGenerationSupportsSelections,
} from "./prepared-model-runtime.plugin-generation.js";
import { createPreparedModelRuntimeLease } from "./prepared-model-runtime.plugin-lifetime.js";
import {
  retirePreparedModelRuntimeOwnerIfUnused,
  type PreparedModelRuntimeOwnerRetention,
} from "./prepared-model-runtime.retention.js";
import type {
  PreparedModelRuntimeLeaseOptions,
  PreparedModelRuntimePluginGeneration,
} from "./prepared-model-runtime.types.js";

type PreparedModelRuntimeLeaseContext = {
  captureLifetime(): () => void;
  owners: Map<string, PreparedModelRuntimeOwner>;
  agentBuildCompletions: Map<string, Promise<void>>;
  retainedDirectRunOwners: PreparedModelRuntimeOwnerRetention;
  retainedGatewayRunOwners: PreparedModelRuntimeOwnerRetention;
  getBuildTimeoutMs(): number;
  getGatewayLifecycleActive(): boolean;
  getPendingReplacement(
    input?: PreparedModelRuntimeInput,
  ): PreparedModelRuntimeReplacement | undefined;
  ensureReady(params: { agentId: string; abortSignal?: AbortSignal }): Promise<void>;
};

function modelCatalogConfigFingerprint(config: PreparedModelRuntimeInput["config"]): string {
  return hashRuntimeConfigValue({
    models: config.models,
    auth: config.auth,
    plugins: config.plugins,
  });
}

type RequestedCatalogTarget = Readonly<{
  provider: string;
  modelId?: string;
}>;

type InheritedCatalogCandidateScore = Readonly<{
  usable: boolean;
  readyTargetCount: number;
  matchedModelTargetCount: number;
  acceptedOriginTargetCount: number;
  usableEntryTargetCount: number;
  usableRouteCount: number;
  catalogAuthoritative: boolean;
  isDefaultAgent: boolean;
}>;

function isUsableCatalogEntry(entry: ModelCatalogEntry): boolean {
  return entry.contextCapacitySource !== "unaccepted-starter" && entry.status !== "disabled";
}

function catalogRouteKey(entry: ModelCatalogEntry): string {
  return JSON.stringify([
    normalizeProviderId(entry.provider),
    entry.id,
    entry.api ?? "",
    entry.baseUrl ?? "",
    entry.nativeRuntime ?? "",
  ]);
}

function resolveRequestedCatalogTargets(
  owner: PreparedModelRuntimeOwner,
  snapshot: PreparedModelRuntimeSnapshot,
): readonly RequestedCatalogTarget[] {
  const fromSelections = (owner.input.runtimePluginSelections ?? [])
    .map((selection) => ({
      provider: normalizeProviderId(selection.provider),
      modelId: selection.modelId.trim() || undefined,
    }))
    .filter((target) => target.provider.length > 0);
  if (fromSelections.length > 0) {
    return fromSelections;
  }
  const configured = resolveDefaultModelForAgent({
    cfg: owner.input.config,
    agentId: owner.input.agentId,
    manifestPlugins: snapshot.metadataSnapshot,
    allowPluginNormalization: false,
  });
  if (configured?.provider) {
    const provider = normalizeProviderId(configured.provider);
    if (provider) {
      return [{ provider, modelId: configured.model.trim() || undefined }];
    }
  }
  return [];
}

function scorePublishedCatalogForTargets(
  catalog: ModelCatalogSnapshot,
  targets: readonly RequestedCatalogTarget[],
  isDefaultAgent: boolean,
): InheritedCatalogCandidateScore {
  const catalogAuthoritative = catalog.authoritative !== false;
  if (targets.length === 0) {
    const hasFailedOutcome =
      catalog.providerOutcomes?.some((outcome) => outcome.status !== "ready") ?? false;
    const hasRefreshFailure =
      catalog.refreshFailed === true || (catalog.refreshFailures?.length ?? 0) > 0;
    const usableEntries = catalog.entries.filter(isUsableCatalogEntry);
    const usableVariants = catalog.routeVariants.filter(isUsableCatalogEntry);
    const hasUsableRows = usableEntries.length > 0 || usableVariants.length > 0;
    const ready = !hasFailedOutcome && !hasRefreshFailure && catalogAuthoritative && hasUsableRows;
    const hasAcceptedOrigin = (catalog.acceptedDiscoveryOrigins?.length ?? 0) > 0;
    const usableRouteCount = new Set([...usableEntries, ...usableVariants].map(catalogRouteKey))
      .size;
    return {
      usable: ready || hasAcceptedOrigin || hasUsableRows,
      readyTargetCount: ready ? 1 : 0,
      matchedModelTargetCount: hasUsableRows ? 1 : 0,
      acceptedOriginTargetCount: hasAcceptedOrigin ? 1 : 0,
      usableEntryTargetCount: hasUsableRows ? 1 : 0,
      usableRouteCount,
      catalogAuthoritative,
      isDefaultAgent,
    };
  }

  let readyTargetCount = 0;
  let matchedModelTargetCount = 0;
  let acceptedOriginTargetCount = 0;
  let usableEntryTargetCount = 0;
  let usableRouteCount = 0;
  let usable = false;

  for (const target of targets) {
    const { provider, modelId } = target;
    const outcomes = (catalog.providerOutcomes ?? []).filter(
      (outcome) => normalizeProviderId(outcome.provider) === provider,
    );
    const hasReadyOutcome = outcomes.some((outcome) => outcome.status === "ready");
    const hasFailedOutcome = outcomes.some((outcome) => outcome.status !== "ready");
    const hasAcceptedOrigin = (catalog.acceptedDiscoveryOrigins ?? []).some(
      (origin) => normalizeProviderId(origin.provider) === provider,
    );
    const hasRefreshFailure =
      catalog.refreshFailures?.some(
        (failure) =>
          failure.provider !== undefined && normalizeProviderId(failure.provider) === provider,
      ) ?? false;
    const isPending =
      catalog.pendingProviders?.some((pending) => normalizeProviderId(pending) === provider) ??
      false;
    const usableEntries = catalog.entries.filter(
      (entry) => normalizeProviderId(entry.provider) === provider && isUsableCatalogEntry(entry),
    );
    const usableVariants = catalog.routeVariants.filter(
      (entry) => normalizeProviderId(entry.provider) === provider && isUsableCatalogEntry(entry),
    );
    const hasUsableRows = usableEntries.length > 0 || usableVariants.length > 0;
    const providerReady =
      !hasFailedOutcome &&
      !hasRefreshFailure &&
      !isPending &&
      (hasReadyOutcome ||
        hasAcceptedOrigin ||
        (outcomes.length === 0 && catalogAuthoritative && hasUsableRows));
    const matchesRequestedModel = modelId
      ? findModelInCatalog(usableEntries, provider, modelId) !== undefined ||
        findModelInCatalog(usableVariants, provider, modelId) !== undefined
      : hasUsableRows;
    const routePool =
      modelId && matchesRequestedModel
        ? [
            ...usableEntries.filter(
              (entry) => findModelInCatalog([entry], provider, modelId) !== undefined,
            ),
            ...usableVariants.filter(
              (entry) => findModelInCatalog([entry], provider, modelId) !== undefined,
            ),
          ]
        : [...usableEntries, ...usableVariants];

    if (providerReady) {
      readyTargetCount += 1;
    }
    if (matchesRequestedModel) {
      matchedModelTargetCount += 1;
    }
    if (hasAcceptedOrigin) {
      acceptedOriginTargetCount += 1;
    }
    if (hasUsableRows) {
      usableEntryTargetCount += 1;
    }
    usableRouteCount += new Set(routePool.map(catalogRouteKey)).size;
    if (providerReady || hasAcceptedOrigin || hasUsableRows) {
      usable = true;
    }
  }

  return {
    usable,
    readyTargetCount,
    matchedModelTargetCount,
    acceptedOriginTargetCount,
    usableEntryTargetCount,
    usableRouteCount,
    catalogAuthoritative,
    isDefaultAgent,
  };
}

function compareInheritedCatalogCandidates(
  left: { candidate: PreparedModelRuntimeOwner; score: InheritedCatalogCandidateScore },
  right: { candidate: PreparedModelRuntimeOwner; score: InheritedCatalogCandidateScore },
): number {
  return (
    right.score.readyTargetCount - left.score.readyTargetCount ||
    right.score.matchedModelTargetCount - left.score.matchedModelTargetCount ||
    right.score.acceptedOriginTargetCount - left.score.acceptedOriginTargetCount ||
    right.score.usableEntryTargetCount - left.score.usableEntryTargetCount ||
    right.score.usableRouteCount - left.score.usableRouteCount ||
    Number(right.score.catalogAuthoritative) - Number(left.score.catalogAuthoritative) ||
    Number(right.score.isDefaultAgent) - Number(left.score.isDefaultAgent) ||
    (left.candidate.input.agentId ?? "").localeCompare(right.candidate.input.agentId ?? "")
  );
}

/**
 * When a prospective/unconfigured agent (e.g. `agents.create` onboarding
 * preflight) has no configured owner yet, reuse the passive published model
 * catalog from a matching configured owner when environment, credential mode,
 * effective auth identity, and provider/model config match, ranking multiple
 * publications by usable catalog facts for the requested provider.
 */
function effectiveAuthIdentityMatches(
  candidate: PreparedModelRuntimeSnapshot,
  target: PreparedModelRuntimeSnapshot,
): boolean {
  const candidateAuthData = candidate.createStores().authStorage.getAll();
  const targetAuthData = target.createStores().authStorage.getAll();
  if (!isDeepStrictEqual(candidateAuthData, targetAuthData)) {
    return false;
  }
  const publishedCatalog = candidate.readFullModelCatalog?.() ?? candidate.modelCatalog;
  const candidateCatalogAuth = getPreparedModelFullCatalogAuth(publishedCatalog);
  const candidateProfiles =
    candidateCatalogAuth?.authStore?.profiles ??
    getPreparedModelRuntimeAuthStore(candidate)?.profiles;
  const targetProfiles = getPreparedModelRuntimeAuthStore(target)?.profiles;
  if (candidateProfiles !== undefined || targetProfiles !== undefined) {
    return isDeepStrictEqual(candidateProfiles, targetProfiles);
  }
  return true;
}

function resolveInheritedCatalogOwner(
  owners: Map<string, PreparedModelRuntimeOwner>,
  owner: PreparedModelRuntimeOwner,
  snapshot: PreparedModelRuntimeSnapshot,
): PreparedModelRuntimeOwner | undefined {
  const inheritedAuthDir = owner.input.inheritedAuthDir;
  if (inheritedAuthDir && inheritedAuthDir === owner.input.agentDir) {
    return undefined;
  }
  const expectedConfig = modelCatalogConfigFingerprint(owner.input.config);
  const candidates = [...owners.values()].filter(
    (candidate) =>
      candidate.provenance === "configured" &&
      candidate.snapshot !== undefined &&
      !candidate.pending &&
      !candidate.needsRefresh &&
      !candidate.refreshError &&
      candidate.input.agentDir !== owner.input.agentDir &&
      (!inheritedAuthDir || candidate.input.agentDir === inheritedAuthDir) &&
      candidate.input.skipCredentials === owner.input.skipCredentials &&
      candidate.environmentFingerprint === owner.environmentFingerprint &&
      modelCatalogConfigFingerprint(candidate.input.config) === expectedConfig &&
      effectiveAuthIdentityMatches(candidate.snapshot, snapshot),
  );
  if (candidates.length === 0) {
    return undefined;
  }
  let defaultAgentId: string | undefined;
  if (!inheritedAuthDir && candidates.length > 1) {
    try {
      defaultAgentId = resolveDefaultAgentId(owner.input.config);
    } catch {
      defaultAgentId = undefined;
    }
  }
  const targets = resolveRequestedCatalogTargets(owner, snapshot);
  const ranked = candidates
    .flatMap((candidate) => {
      const catalog = candidate.snapshot?.readFullModelCatalog?.();
      if (!catalog) {
        return [];
      }
      const score = scorePublishedCatalogForTargets(
        catalog,
        targets,
        defaultAgentId !== undefined && candidate.input.agentId === defaultAgentId,
      );
      return score.usable ? [{ candidate, score }] : [];
    })
    .toSorted(compareInheritedCatalogCandidates);
  return ranked[0]?.candidate;
}

function createPreparedModelRuntimeAdmissionClaim(context: PreparedModelRuntimeLeaseContext) {
  let claimed: { key: string; owner: PreparedModelRuntimeOwner } | undefined;
  const release = () => {
    if (!claimed) {
      return;
    }
    const { key, owner } = claimed;
    claimed = undefined;
    owner.admissionCount = Math.max(0, (owner.admissionCount ?? 1) - 1);
    retirePreparedModelRuntimeOwnerIfUnused(
      context.owners,
      key,
      owner,
      context.retainedDirectRunOwners.has(key, owner) ||
        context.retainedGatewayRunOwners.has(key, owner),
    );
  };
  return {
    claim: (key: string, owner: PreparedModelRuntimeOwner) => {
      if (claimed?.key === key && claimed.owner === owner) {
        return;
      }
      release();
      if (
        (owner.provenance !== "run" && owner.provenance !== "ephemeral") ||
        context.owners.get(key) !== owner
      ) {
        return;
      }
      owner.admissionCount = (owner.admissionCount ?? 0) + 1;
      claimed = { key, owner };
    },
    release,
  };
}

function preparedModelRuntimeBorrowMatchesInput(
  borrowed: PreparedModelRuntimeSnapshot,
  generation: PreparedModelRuntimePluginGeneration,
  input: PreparedModelRuntimeInput,
  allowWorkspaceChange = false,
): boolean {
  return (
    borrowed.metadataSnapshot === generation.pluginMetadataSnapshot &&
    preparedModelRuntimeConfigsMatch(borrowed.config, input.config) &&
    borrowed.agentId === input.agentId &&
    borrowed.agentDir === input.agentDir &&
    borrowed.inheritedAuthDir === input.inheritedAuthDir &&
    (allowWorkspaceChange || borrowed.workspaceDir === input.workspaceDir) &&
    (!input.allowGatewaySubagentBinding || borrowed.allowGatewaySubagentBinding) &&
    !input.readOnly &&
    !input.loadRuntimePlugins &&
    !input.skipCredentials &&
    !input.env &&
    preparedPluginGenerationSupportsSelections(generation, input)
  );
}

export async function acquirePreparedModelRuntimeLeaseFromOwners(
  rawInput: PreparedModelRuntimeInput,
  provenance: "run" | "ephemeral",
  context: PreparedModelRuntimeLeaseContext,
  options: PreparedModelRuntimeLeaseOptions = {},
): Promise<PreparedModelRuntimeLease> {
  const assertLifetime = context.captureLifetime();
  const generation = options.pluginGeneration ?? getPreparedModelRuntimePluginGeneration();
  const borrowed = generation && getPreparedModelRuntimeBorrowedSnapshot(generation);
  const input = {
    ...rawInput,
    readPolicyConfig:
      rawInput.readPolicyConfig ??
      (borrowed?.config === rawInput.config
        ? getPreparedModelRuntimePolicyConfigReader(borrowed)
        : undefined) ??
      createRuntimeConfigReader(rawInput.config),
  };
  const assertAdmission = () => {
    assertLifetime();
    if (options.abortSignal?.aborted) {
      throw createAbortError("Prepared model runtime lease admission aborted", {
        cause: options.abortSignal.reason,
      });
    }
  };
  const acquire = () =>
    acquirePreparedModelRuntimeLeaseAttempt(input, provenance, context, options, assertAdmission);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await (attempt === 0
        ? acquire()
        : runOutsidePreparedModelRuntimePluginGenerationScope(() =>
            runOutsidePluginRuntimeGenerationScope(acquire),
          ));
    } catch (error) {
      if (
        !(error instanceof PreparedModelRuntimePublicationSupersededError) ||
        provenance !== "run" ||
        options.pluginGeneration ||
        getPreparedModelRuntimePluginGeneration()
      ) {
        throw error;
      }
      assertAdmission();
      if (attempt === 1) {
        throw new PreparedModelRuntimePublicationSupersededError(
          "Model runtime changed during both preparation attempts; retry the request",
          { cause: error },
        );
      }
    }
  }
}

async function acquirePreparedModelRuntimeLeaseAttempt(
  rawInput: PreparedModelRuntimeInput,
  provenance: "run" | "ephemeral",
  context: PreparedModelRuntimeLeaseContext,
  options: PreparedModelRuntimeLeaseOptions,
  assertAdmission: () => void,
): Promise<PreparedModelRuntimeLease> {
  assertAdmission();
  const generation = options.pluginGeneration ?? getPreparedModelRuntimePluginGeneration();
  const borrowed = generation && getPreparedModelRuntimeBorrowedSnapshot(generation);
  if (provenance === "run" && options.catalogMode !== "live" && generation && borrowed) {
    const deriveSelections = options.deriveRuntimePluginSelections;
    const input = normalizePreparedModelRuntimeInput({
      ...rawInput,
      ...(deriveSelections
        ? {
            runtimePluginSelections: withPluginMetadataSnapshotScope(
              generation.pluginMetadataSnapshot,
              () => [
                ...(rawInput.runtimePluginSelections ?? []),
                ...deriveSelections({
                  config: rawInput.config,
                  metadataSnapshot: generation.pluginMetadataSnapshot,
                }),
              ],
              { trustConfigIdentity: true },
            ),
          }
        : {}),
    });
    if (preparedModelRuntimeBorrowMatchesInput(borrowed, generation, input)) {
      assertAdmission();
      return createPreparedModelRuntimeLease(
        withPreparedModelRuntimePolicyConfig(borrowed, input.readPolicyConfig),
        generation,
      );
    }
  }
  if (!getPreparedSharedAuthStoreOwnership(rawInput.env ?? process.env)) {
    await prepareSharedAuthStoreOwnership(rawInput.env);
  }
  assertAdmission();
  let replacement = context.getPendingReplacement(rawInput);
  const maxWaits = options.waitForReplacementPublication ? Number.POSITIVE_INFINITY : 3;
  for (let waits = 0; replacement && waits < maxWaits; waits += 1) {
    assertPreparedModelRuntimeAdmissionCanWait();
    const awaited = replacement;
    await racePromiseWithAbortSignal(awaited.promise, options.abortSignal);
    assertAdmission();
    replacement = context.getPendingReplacement(rawInput);
    if (replacement === awaited && options.waitForReplacementPublication) {
      break;
    }
  }
  if (replacement) {
    throw new PreparedModelRuntimeOwnerNotPublishedError(
      `prepared model runtime lease admission made no publication progress for ${rawInput.agentDir}; retry the request`,
    );
  }

  let input = normalizePreparedModelRuntimeInput({
    ...rawInput,
    preserveWorkspaceDirOnRefresh:
      rawInput.preserveWorkspaceDirOnRefresh ?? rawInput.workspaceDir !== undefined,
  });
  if (provenance === "run" && context.getGatewayLifecycleActive()) {
    const configured = resolveConfiguredOwner(context.owners, input);
    const recoveryAgentId = configured?.input.agentId;
    if (configured?.catalogRecovery && configured.needsRefresh && recoveryAgentId) {
      await runOutsidePreparedModelRuntimePluginGenerationScope(() =>
        runOutsidePluginRuntimeGenerationScope(() =>
          context.ensureReady({ agentId: recoveryAgentId, abortSignal: options.abortSignal }),
        ),
      );
      assertAdmission();
    }
    if (configured?.pending) {
      assertPreparedModelRuntimeAdmissionCanWait(configured);
      await racePromiseWithAbortSignal(configured.pending, options.abortSignal);
      assertAdmission();
    }
  }
  if (provenance === "run" && !options.pluginGeneration && context.getGatewayLifecycleActive()) {
    try {
      input = rebindInputToCommittedConfiguredOwner(context.owners, input);
    } catch (error) {
      if (!isPreparedModelRuntimeMissingOwnerError(error)) {
        throw error;
      }
      const existing = context.owners.get(ownerKey(input));
      const reservedSetup = input.agentId !== undefined && isReservedSystemAgentId(input.agentId);
      if (!existing && !reservedSetup) {
        throw error;
      }
    }
  }

  let pluginMetadataSnapshot = options.pluginMetadataSnapshot;
  if (options.deriveRuntimePluginSelections) {
    pluginMetadataSnapshot =
      options.pluginGeneration?.pluginMetadataSnapshot ??
      pluginMetadataSnapshot ??
      (await resolvePluginMetadataSnapshotAsync({
        config: input.config,
        env: input.env,
        workspaceDir: input.workspaceDir,
        allowWorkspaceScopedCurrent: true,
      }));
    const metadataSnapshot = pluginMetadataSnapshot;
    const deriveSelections = options.deriveRuntimePluginSelections;
    input = withPluginMetadataSnapshotScope(
      pluginMetadataSnapshot,
      () =>
        normalizePreparedModelRuntimeInput({
          ...input,
          runtimePluginSelections: [
            ...(rawInput.runtimePluginSelections ?? []),
            ...deriveSelections({ config: input.config, metadataSnapshot }),
          ],
        }),
      { trustConfigIdentity: true },
    );
  }

  const key = ownerKey(input);
  const admission = createPreparedModelRuntimeAdmissionClaim(context);
  try {
    let owner = context.owners.get(key);
    const configuredOwner = resolveConfiguredOwner(context.owners, input);
    const requestedGeneration = options.pluginGeneration;
    const activeBorrowedSnapshot =
      requestedGeneration && getPreparedModelRuntimeBorrowedSnapshot(requestedGeneration);
    const generationAuthorityOwner =
      configuredOwner ??
      (activeBorrowedSnapshot
        ? resolveConfiguredOwner(context.owners, {
            ...input,
            agentId: activeBorrowedSnapshot.agentId,
            agentDir: activeBorrowedSnapshot.agentDir,
            config: activeBorrowedSnapshot.config,
            inheritedAuthDir: activeBorrowedSnapshot.inheritedAuthDir,
            workspaceDir: activeBorrowedSnapshot.workspaceDir,
          })
        : undefined);
    const configuredGeneration = generationAuthorityOwner?.pluginGeneration;
    const requiredConfiguredGeneration =
      requestedGeneration && getPreparedPluginGenerationConfiguredBase(requestedGeneration);
    const requestedGenerationIsCurrent =
      configuredGeneration === requestedGeneration ||
      (requestedGeneration !== undefined &&
        configuredGeneration !== undefined &&
        activeBorrowedSnapshot !== undefined &&
        input.runtimePluginSelections !== undefined &&
        requiredConfiguredGeneration === configuredGeneration &&
        preparedModelRuntimeBorrowMatchesInput(
          activeBorrowedSnapshot,
          requestedGeneration,
          input,
          true,
        ));
    if (
      provenance === "run" &&
      context.getGatewayLifecycleActive() &&
      requestedGeneration &&
      ((requiredConfiguredGeneration !== undefined && !generationAuthorityOwner) ||
        (generationAuthorityOwner &&
          (generationAuthorityOwner.needsRefresh || !requestedGenerationIsCurrent)))
    ) {
      throw new PreparedModelRuntimePublicationSupersededError(
        `prepared model runtime plugin generation was superseded for ${input.agentDir}`,
      );
    }

    const inventoryInput = resolveInventoryInput(input, configuredOwner);
    if (
      provenance === "run" &&
      context.getGatewayLifecycleActive() &&
      options.catalogMode === "static" &&
      !options.pluginGeneration &&
      !options.pluginMetadataSnapshot &&
      !input.readOnly &&
      !input.loadRuntimePlugins &&
      !input.skipCredentials &&
      configuredOwner?.snapshot &&
      configuredOwner.pluginGeneration &&
      !configuredOwner.pending &&
      !configuredOwner.needsRefresh &&
      !configuredOwner.refreshError &&
      configuredOwner.snapshot.config === input.config &&
      ownerKey({ ...configuredOwner.input, runtimePluginSelections: undefined }) ===
        ownerKey({ ...inventoryInput, runtimePluginSelections: undefined }) &&
      preparedPluginGenerationSupportsSelections(configuredOwner.pluginGeneration, inventoryInput)
    ) {
      owner = configuredOwner;
    }

    const ownerGenerationChanged = () =>
      (options.pluginGeneration !== undefined &&
        !preparedPluginGenerationReusesBase(
          owner?.pending ? owner.pendingPluginGeneration : owner?.pluginGeneration,
          options.pluginGeneration,
        )) ||
      (options.catalogMode === "live" && owner?.catalogMode === "static");
    if (owner?.pending) {
      assertPreparedModelRuntimeAdmissionCanWait(owner);
      admission.claim(key, owner);
      await racePromiseWithAbortSignal(owner.pending, options.abortSignal);
      assertAdmission();
    }

    let snapshot: PreparedModelRuntimeSnapshot;
    const staleDynamicOwner =
      owner?.needsRefresh && (owner.provenance === "run" || owner.provenance === "ephemeral");
    if (!owner || staleDynamicOwner || ownerGenerationChanged()) {
      const publication = publishModelRuntimeSnapshot(
        input,
        context.owners,
        context.agentBuildCompletions,
        context.getBuildTimeoutMs(),
        undefined,
        provenance,
        options.catalogMode,
        options.pluginGeneration,
        pluginMetadataSnapshot,
      );
      owner = context.owners.get(key);
      if (!owner) {
        throw new PreparedModelRuntimeOwnerNotPublishedError(
          `prepared model runtime owner was not published for ${input.agentDir}`,
        );
      }
      admission.claim(key, owner);
      snapshot = await racePromiseWithAbortSignal(publication, options.abortSignal);
    } else {
      if (owner.needsRefresh) {
        throw owner.refreshError ?? new Error("prepared model runtime refresh is pending");
      }
      if (
        !owner.snapshot ||
        (input.readOnly && !preparedModelRuntimeConfigsMatch(owner.input.config, input.config))
      ) {
        throw new PreparedModelRuntimeOwnerNotPublishedError(
          `prepared model runtime owner was not published for ${input.agentDir}`,
        );
      }
      snapshot = owner.snapshot;
    }
    assertAdmission();
    if (owner.needsRefresh || owner.snapshot !== snapshot) {
      throw new PreparedModelRuntimePublicationSupersededError(
        `prepared model runtime publication was superseded for ${input.agentDir}`,
      );
    }
    const catalogOwner =
      configuredOwner &&
      ownerKey({
        ...configuredOwner.input,
        loadRuntimePlugins: false,
        runtimePluginPurpose: undefined,
        runtimePluginSelections: undefined,
      }) ===
        ownerKey({
          ...inventoryInput,
          loadRuntimePlugins: false,
          runtimePluginPurpose: undefined,
          runtimePluginSelections: undefined,
        })
        ? configuredOwner
        : !configuredOwner
          ? (resolveInheritedCatalogOwner(context.owners, owner, snapshot) ?? owner)
          : owner;
    snapshot = capturePreparedModelRuntimeCatalog(snapshot, catalogOwner.snapshot);
    snapshot = withPreparedModelRuntimePolicyConfig(snapshot, input.readPolicyConfig);
    const pluginGeneration = owner.pluginGeneration!;
    if (options.pluginGeneration) {
      bindPreparedPluginGenerationConfiguredBase(pluginGeneration, options.pluginGeneration);
    }
    if (owner.provenance !== provenance) {
      return createPreparedModelRuntimeLease(snapshot, pluginGeneration);
    }
    if (provenance === "run" && options.retainIdleRunOwner) {
      context.retainedDirectRunOwners.retain(key, owner, context.owners);
    } else if (provenance === "run" && context.getGatewayLifecycleActive()) {
      context.retainedGatewayRunOwners.retain(key, owner, context.owners);
    }
    const lease = createPreparedModelRuntimeLease(snapshot, pluginGeneration, () => {
      owner.leaseCount = Math.max(0, (owner.leaseCount ?? 1) - 1);
      retirePreparedModelRuntimeOwnerIfUnused(
        context.owners,
        key,
        owner,
        context.retainedDirectRunOwners.has(key, owner) ||
          context.retainedGatewayRunOwners.has(key, owner),
      );
    });
    owner.leaseCount = (owner.leaseCount ?? 0) + 1;
    admission.release();
    return lease;
  } finally {
    admission.release();
  }
}
