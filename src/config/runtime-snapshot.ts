import { isDeepStrictEqual } from "node:util";
import { setRuntimeTimeoutDefaults } from "../../packages/normalization-core/src/timeout-defaults.js";
import { clearExecutablePathCache } from "../infra/executable-path.js";
import { prepareRuntimePluginsConfig } from "../plugins/config-state.js";
import type { PreparedConfigSecrets } from "../secrets/runtime-preflight.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { isDeeplyFrozenPlainData } from "../shared/immutable-data.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";
import {
  cloneEnvWithPlatformSemantics,
  resetPublishedConfigRuntimeEnv,
  type PreparedConfigRuntimeEnv,
} from "./config-env-vars.js";
import {
  cloneConfigWithResolutionFacts,
  copyConfigResolutionFacts,
  getConfigResolutionFacts,
  serializeConfigResolutionFacts,
} from "./resolution-facts.js";
import {
  captureRuntimeConfigWithSource,
  type CapturedRuntimeConfigRead,
  getRuntimeConfigCapture,
  recordPublishedRuntimeConfigSource,
} from "./runtime-config-capture-state.js";
import { runtimeConfigPublication } from "./runtime-config-publication.js";
import { configSnapshotsMatch } from "./runtime-config-snapshot-match.js";
import { runtimeSessionPublicationChangeScope } from "./runtime-session-changes.js";
import {
  hashRuntimeConfigValue,
  hashModelConfig,
  matchesRuntimeConfigValueFact,
  matchesRuntimeSourceConfigValueFact,
  prepareRuntimeConfigValueFact,
  type RuntimeConfigValueFact,
} from "./runtime-snapshot-value-fact.js";
import type { SshDestination } from "./ssh-machine-credentials.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "./types.js";

export type RuntimeConfigSnapshotRefreshOptions = {
  assertPreflightCurrent?: () => void;
  verifiedSshDestinations?: ReadonlyMap<string, SshDestination>;
  prepareSecrets?: <T extends PreparedConfigSecrets>(
    candidate: OpenClawConfig,
    prepare: () => Promise<T>,
    acceptedSource?: OpenClawConfig,
  ) => Promise<T>;
  includeAuthStoreRefs?: boolean;
  requireImmediateApplication?: boolean;
};

export type RuntimeConfigSnapshotRefreshParams = RuntimeConfigSnapshotRefreshOptions & {
  sourceConfig: OpenClawConfig;
  preflightResult?: unknown;
  assertCurrent?: () => void;
};
type MaybePromise<T> = T | Promise<T>;

export type RuntimeConfigSnapshotPreparationContext = { env?: NodeJS.ProcessEnv };

export type ConfigWriteAfterWrite =
  | { mode: "auto" }
  | { mode: "restart"; reason: string }
  | { mode: "none"; reason: string };

export type ConfigWriteFollowUp =
  | (Exclude<ConfigWriteAfterWrite, { mode: "restart" }> & { requiresRestart: false })
  | (Extract<ConfigWriteAfterWrite, { mode: "restart" }> & { requiresRestart: true });

export function resolveConfigWriteAfterWrite(
  afterWrite?: ConfigWriteAfterWrite,
): ConfigWriteAfterWrite {
  return afterWrite ?? { mode: "auto" };
}

export function resolveConfigWriteFollowUp(
  afterWrite?: ConfigWriteAfterWrite,
): ConfigWriteFollowUp {
  const resolved = resolveConfigWriteAfterWrite(afterWrite);
  if (resolved.mode === "restart") {
    return {
      mode: "restart",
      reason: resolved.reason,
      requiresRestart: true,
    };
  }
  if (resolved.mode === "none") {
    return {
      mode: "none",
      reason: resolved.reason,
      requiresRestart: false,
    };
  }
  return {
    mode: "auto",
    requiresRestart: false,
  };
}

export type RuntimeConfigSnapshotRefreshHandler = {
  preflight?: (params: RuntimeConfigSnapshotRefreshParams) => MaybePromise<unknown>;
  refresh: (params: RuntimeConfigSnapshotRefreshParams) => boolean | Promise<boolean>;
  clearOnRefreshFailure?: () => void;
};

export type RuntimeConfigWriteNotification = {
  configPath: string;
  snapshot: ConfigFileSnapshot;
  sourceConfig: OpenClawConfig;
  runtimeConfig: OpenClawConfig;
  persistedHash: string;
  revision: number;
  fingerprint: string;
  sourceFingerprint: string | null;
  afterWrite?: ConfigWriteAfterWrite;
  runtimeRefresh?: RuntimeConfigSnapshotRefreshOptions;
  preparedCandidate?: RuntimeConfigWritePreparedCandidate;
  preparedCandidatesByOwner?: ReadonlyMap<symbol, RuntimeConfigWritePreparedCandidate>;
};

export type RuntimeConfigWritePreparedCandidate = {
  runtimeConfig: OpenClawConfig;
  compareConfig: OpenClawConfig;
  runtimeEnv?: PreparedConfigRuntimeEnv;
  reapplyRuntimeOverlays?: (config: OpenClawConfig) => OpenClawConfig;
  reapplyCompareOverlays?: (config: OpenClawConfig) => OpenClawConfig;
};

export type RuntimeConfigSnapshotMetadata = {
  revision: number;
  fingerprint: string;
  sourceFingerprint: string | null;
};

let runtimeConfigSnapshot: OpenClawConfig | null = null;
let runtimeConfigCapturedSnapshot: OpenClawConfig | null = null;
let runtimeConfigSourceSnapshot: OpenClawConfig | null = null;
let runtimeConfigSnapshotMetadata: RuntimeConfigSnapshotMetadata | null = null;
let runtimeModelConfigCacheKey: string | null = null;
let runtimeConfigValueFact: RuntimeConfigValueFact | null = null;
let runtimeSourceConfigValueFact: RuntimeConfigValueFact | null = null;
let runtimeConfigAppliedHash: string | null = null;
let runtimeConfigSnapshotRevision = 0;
let runtimeConfigSnapshotRefreshHandler: RuntimeConfigSnapshotRefreshHandler | null = null;
type ManagedRuntimeConfigWritePreflight = (
  sourceConfig: OpenClawConfig,
  refreshOptions?: RuntimeConfigSnapshotRefreshOptions,
  baseSnapshot?: ConfigFileSnapshot,
) => MaybePromise<RuntimeConfigWritePreparedCandidate>;
const managedRuntimeConfigWriteOwners = new Map<
  string,
  Set<{
    id: symbol;
    preflight?: ManagedRuntimeConfigWritePreflight;
  }>
>();
const runtimeConfigWriteListeners = new Set<(event: RuntimeConfigWriteNotification) => void>();
const runtimeConfigSnapshotPreparers = new Map<
  Parameters<typeof registerRuntimeConfigSnapshotPreparer>[0],
  Parameters<typeof registerRuntimeConfigSnapshotPreparer>[1]
>();

export { hashRuntimeConfigValue } from "./runtime-snapshot-value-fact.js";

export function setRuntimeConfigSnapshot(
  config: OpenClawConfig,
  sourceConfig?: OpenClawConfig,
): void {
  preparePublishedRuntimeConfigSnapshot(config, sourceConfig, false);
}

function preparePublishedRuntimeConfigSnapshot(
  inputConfig: OpenClawConfig,
  sourceConfig: OpenClawConfig | undefined,
  valuesUnchanged: boolean,
): void {
  const config = getRuntimeConfigCapture(inputConfig)
    ? cloneConfigWithResolutionFacts(inputConfig)
    : inputConfig;
  const factSource = getConfigResolutionFacts(config) !== null ? config : (sourceConfig ?? config);
  copyConfigResolutionFacts(factSource, config);
  for (const prepare of runtimeConfigSnapshotPreparers.keys()) {
    prepare(config);
  }
  publishRuntimeConfigSnapshot(config, sourceConfig, valuesUnchanged);
}

function publishRuntimeConfigSnapshot(
  config: OpenClawConfig,
  sourceConfig?: OpenClawConfig,
  valuesUnchanged = false,
): void {
  const configFact = prepareRuntimeConfigValueFact(config, runtimeConfigValueFact);
  const facts = configFact.facts;
  const previousEditedInPlace =
    runtimeConfigSnapshot !== null &&
    runtimeConfigValueFact !== null &&
    !(
      matchesRuntimeConfigValueFact(runtimeConfigSnapshot, runtimeConfigValueFact) &&
      isDeepStrictEqual(
        serializeConfigResolutionFacts(runtimeConfigSnapshot),
        runtimeConfigValueFact.facts,
      )
    );
  const previousSourceEditedInPlace =
    runtimeConfigSourceSnapshot !== null &&
    runtimeSourceConfigValueFact !== null &&
    !matchesRuntimeSourceConfigValueFact(runtimeConfigSourceSnapshot, runtimeSourceConfigValueFact);
  const sourceMatchesPublished =
    sourceConfig === undefined
      ? runtimeConfigSourceSnapshot === null
      : runtimeConfigSourceSnapshot !== null &&
        runtimeSourceConfigValueFact !== null &&
        matchesRuntimeSourceConfigValueFact(sourceConfig, runtimeSourceConfigValueFact);
  const matchesPublished =
    (runtimeConfigSnapshot !== config || isDeeplyFrozenPlainData(config)) &&
    runtimeConfigSnapshotMetadata?.fingerprint === configFact.fingerprint &&
    isDeepStrictEqual(runtimeConfigValueFact?.facts, facts);
  if (
    (!isDeeplyFrozenPlainData(config) || isDeeplyFrozenPlainData(runtimeConfigSnapshot)) &&
    !previousEditedInPlace &&
    !previousSourceEditedInPlace &&
    sourceMatchesPublished &&
    (valuesUnchanged || matchesPublished)
  ) {
    return;
  }
  const sourceFact =
    sourceConfig && (sourceConfig !== config || !configFact.value)
      ? prepareRuntimeConfigValueFact(sourceConfig, runtimeSourceConfigValueFact)
      : configFact;
  const metadata: RuntimeConfigSnapshotMetadata = {
    revision: ++runtimeConfigSnapshotRevision,
    fingerprint: configFact.fingerprint,
    sourceFingerprint: sourceConfig ? sourceFact.fingerprint : null,
  };
  const scope = runtimeSessionPublicationChangeScope({
    previousRuntimeConfig: runtimeConfigSnapshot,
    runtimeConfig: config,
    previousSourceConfig: runtimeConfigSourceSnapshot,
    sourceConfig,
    runtimeUnchanged: valuesUnchanged || matchesPublished,
    sourceUnchanged: sourceMatchesPublished,
    previousEditedInPlace: previousEditedInPlace || previousSourceEditedInPlace,
  });
  const captured =
    configFact.value && sourceFact.value
      ? captureRuntimeConfigWithSource(config, sourceConfig ?? config, config)
      : null;
  prepareRuntimePluginsConfig(config);
  clearExecutablePathCache();
  runtimeConfigSnapshot = config;
  runtimeConfigCapturedSnapshot = captured;
  runtimeConfigSourceSnapshot = sourceConfig ?? null;
  recordPublishedRuntimeConfigSource(config, sourceConfig ?? config);
  runtimeConfigSnapshotMetadata = metadata;
  if (
    runtimeModelConfigCacheKey === null ||
    configFact !== runtimeConfigValueFact ||
    sourceFact !== runtimeSourceConfigValueFact
  ) {
    runtimeModelConfigCacheKey = hashModelConfig(config, sourceConfig ?? config);
  }
  runtimeConfigPublication.current = { config, revision: metadata };
  setRuntimeTimeoutDefaults(config.timeouts);
  runtimeConfigValueFact = configFact;
  runtimeSourceConfigValueFact = sourceFact;
  sessionChanges.emit({ all: true, scope });
}

export function registerRuntimeConfigSnapshotPreparer(
  prepare: (config: OpenClawConfig) => void,
  options?: {
    prepareAsync: (
      config: OpenClawConfig,
      context: RuntimeConfigSnapshotPreparationContext,
    ) => Promise<() => void>;
  },
): () => void {
  runtimeConfigSnapshotPreparers.set(prepare, options);
  if (runtimeConfigSnapshot) {
    prepare(runtimeConfigSnapshot);
  }
  return () => {
    runtimeConfigSnapshotPreparers.delete(prepare);
  };
}

async function prepareRuntimeConfigSnapshot(
  inputConfig: OpenClawConfig,
  context: RuntimeConfigSnapshotPreparationContext = {},
  assertCurrent?: () => void,
  sourceConfig?: OpenClawConfig,
): Promise<() => void> {
  const config = getRuntimeConfigCapture(inputConfig)
    ? cloneConfigWithResolutionFacts(inputConfig)
    : inputConfig;
  const factSource = getConfigResolutionFacts(config) !== null ? config : (sourceConfig ?? config);
  copyConfigResolutionFacts(factSource, config);
  const prepared = await Promise.allSettled(
    [...runtimeConfigSnapshotPreparers].map(async ([prepare, options]) =>
      options ? options.prepareAsync(config, context) : () => prepare(config),
    ),
  );
  const contributions: Array<() => void> = [];
  for (const result of prepared) {
    if (result.status === "rejected") {
      throw result.reason;
    }
    contributions.push(result.value);
  }
  return () => {
    assertCurrent?.();
    for (const contribute of contributions) {
      contribute();
    }
    assertCurrent?.();
    publishRuntimeConfigSnapshot(config, sourceConfig);
  };
}

export async function setAppliedRuntimeConfigSnapshot(
  config: OpenClawConfig,
  sourceConfig: OpenClawConfig,
): Promise<void> {
  const publish = await prepareRuntimeConfigSnapshot(config, {}, undefined, sourceConfig);
  publish();
  runtimeConfigAppliedHash = hashRuntimeConfigValue(sourceConfig);
}

export function setRuntimeConfigSourceSnapshotIfCurrent(params: {
  expectedRevision: number;
  sourceConfig: OpenClawConfig;
}): boolean {
  if (
    !runtimeConfigSnapshot ||
    !runtimeConfigSnapshotMetadata ||
    runtimeConfigSnapshotMetadata.revision !== params.expectedRevision
  ) {
    return false;
  }
  const published = runtimeConfigSnapshot;
  const sourceFacts = serializeConfigResolutionFacts(params.sourceConfig);
  const valuesUnchanged =
    runtimeConfigValueFact !== null &&
    matchesRuntimeConfigValueFact(published, runtimeConfigValueFact) &&
    isDeepStrictEqual(runtimeConfigValueFact.facts, sourceFacts);
  copyConfigResolutionFacts(params.sourceConfig, published);
  preparePublishedRuntimeConfigSnapshot(published, params.sourceConfig, valuesUnchanged);
  return true;
}

export function resetConfigRuntimeState(options: { preserveConfigEnv?: boolean } = {}): void {
  clearExecutablePathCache();
  prepareRuntimePluginsConfig(null);
  runtimeConfigSnapshot = null;
  runtimeConfigCapturedSnapshot = null;
  runtimeConfigSourceSnapshot = null;
  runtimeConfigSnapshotMetadata = null;
  runtimeModelConfigCacheKey = null;
  runtimeConfigPublication.current = undefined;
  setRuntimeTimeoutDefaults(undefined);
  runtimeConfigValueFact = null;
  runtimeSourceConfigValueFact = null;
  runtimeConfigAppliedHash = null;
  runtimeConfigSnapshotRevision = 0;
  resetPublishedConfigRuntimeEnv({ preserveOwnership: options.preserveConfigEnv });
}

export function clearRuntimeConfigSnapshot(): void {
  resetConfigRuntimeState({ preserveConfigEnv: true });
}

export function getRuntimeConfigSnapshot(options?: { capture?: boolean }): OpenClawConfig | null {
  if (options?.capture && runtimeConfigSnapshot) {
    return (runtimeConfigCapturedSnapshot ??= captureRuntimeConfigWithSource(
      runtimeConfigSnapshot,
      runtimeConfigSourceSnapshot ?? runtimeConfigSnapshot,
    ));
  }
  return runtimeConfigSnapshot;
}

export function readRuntimeConfig(): OpenClawConfig {
  const config = getRuntimeConfigSnapshot();
  if (!config) {
    throw new Error(
      "Runtime config is not prepared. Await captureRuntimeConfigAsyncReader()() first.",
    );
  }
  return config;
}

export function getRuntimeConfigSourceSnapshot(): OpenClawConfig | null {
  return runtimeConfigSourceSnapshot;
}

export function getRuntimeConfigSnapshotMetadata(): RuntimeConfigSnapshotMetadata | null {
  return runtimeConfigSnapshotMetadata;
}

export function getRuntimeConfigAppliedHash(): string | null {
  return runtimeConfigAppliedHash;
}

export function setRuntimeConfigAppliedHash(hash: string | null): void {
  runtimeConfigAppliedHash = hash;
}

export function resolveRuntimeConfigCacheKey(config: OpenClawConfig): string {
  const metadata = runtimeConfigSnapshotMetadata;
  if (metadata && config === runtimeConfigSnapshot) {
    return `runtime:${metadata.revision}:${metadata.fingerprint}`;
  }
  return `config:${hashRuntimeConfigValue(config)}`;
}

export function resolveRuntimeModelConfigCacheKey(config: OpenClawConfig): string {
  if (config === runtimeConfigSnapshot && runtimeModelConfigCacheKey !== null) {
    return runtimeModelConfigCacheKey;
  }
  return hashModelConfig(config, getRuntimeConfigCapture(config)?.source ?? config);
}

export function selectApplicableRuntimeConfig(params: {
  inputConfig?: OpenClawConfig;
  runtimeConfig?: OpenClawConfig | null;
  runtimeSourceConfig?: OpenClawConfig | null;
}): OpenClawConfig | undefined {
  const runtimeConfig = params.runtimeConfig ?? null;
  if (!runtimeConfig) {
    return params.inputConfig;
  }
  const inputConfig = params.inputConfig;
  if (!inputConfig) {
    return runtimeConfig;
  }
  if (inputConfig === runtimeConfig) {
    return inputConfig;
  }
  const runtimeSourceConfig = params.runtimeSourceConfig ?? null;
  if (runtimeSourceConfig && configSnapshotsMatch(inputConfig, runtimeSourceConfig)) {
    return runtimeConfig;
  }
  return inputConfig;
}

export function selectLiveRuntimeConfig(inputConfig: OpenClawConfig): OpenClawConfig;
export function selectLiveRuntimeConfig(inputConfig?: OpenClawConfig): OpenClawConfig | undefined;
export function selectLiveRuntimeConfig(inputConfig?: OpenClawConfig): OpenClawConfig | undefined {
  return selectApplicableRuntimeConfig({
    inputConfig,
    runtimeConfig: runtimeConfigSnapshot,
    runtimeSourceConfig: runtimeConfigSourceSnapshot,
  });
}

export function createRuntimeConfigReader(inputConfig: OpenClawConfig): () => OpenClawConfig {
  const captured = getRuntimeConfigCapture(inputConfig);
  const origin = captured?.origin ?? inputConfig;
  const followsRuntimeConfig =
    captured?.runtimeOwned === true ||
    runtimeConfigSnapshot === origin ||
    (runtimeConfigSourceSnapshot !== null &&
      configSnapshotsMatch(inputConfig, runtimeConfigSourceSnapshot)) ||
    (runtimeConfigSnapshot !== null && configSnapshotsMatch(inputConfig, runtimeConfigSnapshot));
  return () => (followsRuntimeConfig ? runtimeConfigSnapshot : null) ?? inputConfig;
}

export function setRuntimeConfigSnapshotRefreshHandler(
  refreshHandler: RuntimeConfigSnapshotRefreshHandler | null,
): void {
  runtimeConfigSnapshotRefreshHandler = refreshHandler;
}

export function getRuntimeConfigSnapshotRefreshHandler(): RuntimeConfigSnapshotRefreshHandler | null {
  return runtimeConfigSnapshotRefreshHandler;
}

export function registerRuntimeConfigWriteListener(
  listener: (event: RuntimeConfigWriteNotification) => void,
): () => void {
  return registerListener(runtimeConfigWriteListeners, listener);
}

export function registerManagedRuntimeConfigWriteOwner(
  configPath: string,
  preflight?: ManagedRuntimeConfigWritePreflight,
): (() => void) & { ownerId: symbol } {
  const owner = { id: Symbol("managed-runtime-config-write-owner"), preflight };
  const owners = managedRuntimeConfigWriteOwners.get(configPath) ?? new Set();
  owners.add(owner);
  managedRuntimeConfigWriteOwners.set(configPath, owners);
  const unregister = () => {
    const currentOwners = managedRuntimeConfigWriteOwners.get(configPath);
    currentOwners?.delete(owner);
    if (!currentOwners || currentOwners.size === 0) {
      managedRuntimeConfigWriteOwners.delete(configPath);
    }
  };
  return Object.assign(unregister, { ownerId: owner.id });
}

export async function preflightManagedRuntimeConfigWrite(
  configPath: string,
  sourceConfig: OpenClawConfig,
  refreshOptions?: RuntimeConfigSnapshotRefreshOptions,
  baseSnapshot?: ConfigFileSnapshot,
): Promise<Map<symbol, RuntimeConfigWritePreparedCandidate>> {
  const owners = managedRuntimeConfigWriteOwners.get(configPath);
  if (!owners) {
    if (refreshOptions?.requireImmediateApplication) {
      throw new Error(
        "The Gateway cannot apply this activation. Start the Gateway, then retry the saved sign-in.",
      );
    }
    return new Map();
  }
  const preparedCandidates = new Map<symbol, RuntimeConfigWritePreparedCandidate>();
  for (const owner of owners) {
    if (owner.preflight) {
      preparedCandidates.set(
        owner.id,
        await owner.preflight(sourceConfig, refreshOptions, baseSnapshot),
      );
    }
  }
  return preparedCandidates;
}

export function hasManagedRuntimeConfigWriteOwner(configPath: string): boolean {
  return managedRuntimeConfigWriteOwners.has(configPath);
}

export function notifyRuntimeConfigWriteListeners(event: RuntimeConfigWriteNotification): void {
  notifyListeners(runtimeConfigWriteListeners, event);
}

export function loadPinnedRuntimeConfig(loadFresh: () => OpenClawConfig): OpenClawConfig {
  if (runtimeConfigSnapshot) {
    return runtimeConfigSnapshot;
  }
  const config = loadFresh();
  setRuntimeConfigSnapshot(config);
  return getRuntimeConfigSnapshot() ?? config;
}

type RuntimeConfigAsyncLoader = (assertCurrent: () => void) => Promise<{
  sourceConfig?: OpenClawConfig;
  config: OpenClawConfig;
  runtimeEnv?: PreparedConfigRuntimeEnv;
}>;
export function loadPinnedRuntimeConfigAsync(
  loadFresh: RuntimeConfigAsyncLoader,
  options: { assertCurrent?: () => void; capture: true },
): Promise<CapturedRuntimeConfigRead>;
export function loadPinnedRuntimeConfigAsync(
  loadFresh: RuntimeConfigAsyncLoader,
  options?: { assertCurrent?: () => void; capture?: false },
): Promise<OpenClawConfig>;
export async function loadPinnedRuntimeConfigAsync(
  loadFresh: RuntimeConfigAsyncLoader,
  options: { assertCurrent?: () => void; capture?: boolean } = {},
): Promise<OpenClawConfig | CapturedRuntimeConfigRead> {
  const result = (config: OpenClawConfig) =>
    options.capture
      ? {
          config:
            config === runtimeConfigSnapshot
              ? getRuntimeConfigSnapshot({ capture: true })!
              : captureRuntimeConfigWithSource(config, runtimeConfigSourceSnapshot ?? config),
          env: cloneEnvWithPlatformSemantics(process.env),
        }
      : config;
  options.assertCurrent?.();
  if (runtimeConfigSnapshot) {
    return result(runtimeConfigSnapshot);
  }
  const assertCurrent = () => options.assertCurrent?.();
  try {
    const { config, sourceConfig, runtimeEnv } = await loadFresh(assertCurrent);
    options.assertCurrent?.();
    if (runtimeConfigSnapshot) {
      return result(runtimeConfigSnapshot);
    }
    const commit = await prepareRuntimeConfigSnapshot(
      config,
      { env: runtimeEnv?.env },
      options.assertCurrent,
      sourceConfig,
    );
    options.assertCurrent?.();
    if (runtimeConfigSnapshot) {
      return result(runtimeConfigSnapshot);
    }
    const publication = runtimeEnv?.publish();
    try {
      assertCurrent();
      commit();
      publication?.commit();
    } catch (error) {
      publication?.();
      throw error;
    }
    return result(getRuntimeConfigSnapshot() ?? config);
  } catch (error) {
    options.assertCurrent?.();
    if (runtimeConfigSnapshot) {
      return result(runtimeConfigSnapshot);
    }
    throw error;
  }
}

export async function preflightRuntimeSnapshotWrite(params: {
  nextSourceConfig: OpenClawConfig;
  refreshOptions?: RuntimeConfigSnapshotRefreshOptions;
  createRefreshError: (detail: string, cause: unknown) => Error;
  formatRefreshError: (error: unknown) => string;
}): Promise<unknown> {
  if (params.refreshOptions?.requireImmediateApplication) {
    throw new Error(
      "The Gateway cannot apply this activation. Start the Gateway, then retry the saved sign-in.",
    );
  }
  const refreshHandler = getRuntimeConfigSnapshotRefreshHandler();
  if (!refreshHandler?.preflight) {
    return undefined;
  }
  try {
    return await refreshHandler.preflight({
      sourceConfig: params.nextSourceConfig,
      ...params.refreshOptions,
    });
  } catch (error) {
    throw params.createRefreshError(params.formatRefreshError(error), error);
  }
}

export async function finalizeRuntimeSnapshotWrite(
  params: Parameters<typeof preflightRuntimeSnapshotWrite>[0] & {
    hadBothSnapshots: boolean;
    freshConfig: OpenClawConfig | RuntimeConfigAsyncLoader;
    notifyCommittedWrite: () => void;
    preflightResult?: unknown;
    deferRuntimeActivation?: boolean;
    assertCurrent?: () => void;
  },
): Promise<void> {
  const notifyCommittedWrite = () => {
    params.assertCurrent?.();
    params.notifyCommittedWrite();
  };
  params.assertCurrent?.();
  if (params.deferRuntimeActivation) {
    notifyCommittedWrite();
    return;
  }
  const refreshHandler = getRuntimeConfigSnapshotRefreshHandler();
  if (refreshHandler) {
    let refreshed: boolean;
    try {
      refreshed = await refreshHandler.refresh({
        sourceConfig: params.nextSourceConfig,
        ...params.refreshOptions,
        preflightResult: params.preflightResult,
        ...(params.assertCurrent ? { assertCurrent: params.assertCurrent } : {}),
      });
    } catch (error) {
      params.assertCurrent?.();
      try {
        refreshHandler.clearOnRefreshFailure?.();
      } catch {}
      throw params.createRefreshError(params.formatRefreshError(error), error);
    }
    params.assertCurrent?.();
    if (refreshed) {
      notifyCommittedWrite();
      return;
    }
  }

  const assertCurrent = () => params.assertCurrent?.();
  const { config, runtimeEnv } =
    typeof params.freshConfig === "function"
      ? await params.freshConfig(assertCurrent)
      : { config: params.freshConfig };
  assertCurrent();
  const publication = runtimeEnv?.publish();
  try {
    assertCurrent();
    setRuntimeConfigSnapshot(config, params.hadBothSnapshots ? params.nextSourceConfig : undefined);
    publication?.commit();
  } catch (error) {
    publication?.();
    throw error;
  }
  notifyCommittedWrite();
}
