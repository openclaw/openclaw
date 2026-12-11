import fsNode from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import type { DeferredPluginMigration } from "../infra/deferred-plugin-migrations.js";
import { formatErrorMessage } from "../infra/errors.js";
import { assertUpdateDoctorConfigInputHash } from "../infra/update-doctor-config-capture.js";
import { isPathInside } from "../security/scan-paths.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import {
  applyConfigEnvVars,
  cloneEnvWithPlatformSemantics,
  createConfigRuntimeEnvBase,
  withConfigReadEnvChanges,
} from "./config-env-vars.js";
import {
  applyUnsetPathsForWrite,
  resolveManagedUnsetPathsForWrite,
} from "./config-path-mutation.js";
import { getConfigValueAtPath } from "./config-paths.js";
import { assertConfigWriteAllowedInCurrentMode } from "./config-write-guard.js";
import {
  readConfigWriteMigrationFacts,
  preserveDeferredPluginMigrationConfig,
  setDeferredPluginMigrationConfigFacts,
} from "./deferred-plugin-migration-config.js";
import { resolveWriteEnvSnapshotForPath } from "./env-preserve.js";
import { resolveConfigEnvVars } from "./env-substitution.js";
import { GATEWAY_CONFIG_SELECTION_ENV_KEYS } from "./gateway-env-selection.js";
import {
  collectChangedConfigPaths,
  getLegacyTopLevelIncludeBoundary,
  resolveIncludeWriteBoundary,
  type IncludeWriteBoundary,
} from "./include-write-boundary.js";
import { hashConfigIncludeRaw, isInternalIncludeWriteTarget } from "./includes.js";
import {
  awaitsFirstMemoryAgent,
  prepareFirstMemoryAgentReceipt,
} from "./initial-memory-enrollment.js";
import { createInvalidConfigError, formatInvalidConfigDetails } from "./io.invalid-config.js";
import {
  resolveConfigSnapshotHash,
  writeConfigFile,
  type ConfigWriteOptions,
  type ConfigWriteResult,
} from "./io.js";
import { hasWebhookMigrationProgress } from "./io.meta.js";
import {
  coerceConfig,
  containsConfigIncludeDirective,
  hashConfigRaw,
  hashConfigRevision,
} from "./io.read-helpers.js";
import {
  assertManagedRuntimeEnvPublicationCurrent,
  resolveManagedRuntimeEnvBaseline,
} from "./io.runtime-env.js";
import { configWriteCommittedSnapshot } from "./io.types.js";
import { ConfigWritePostCommitError, recoverConfigWriteFailure } from "./io.write-errors.js";
import {
  injectExplicitlySetPaths,
  prepareConfigWriteValues,
  projectConfigWriteSource,
} from "./io.write-prepare.js";
import { applyMergePatch, createMergePatch } from "./merge-patch.js";
import { projectIncludeModelPolicyWrite } from "./model-policy-allowlist-migration.js";
import { reportCommittedBillingRouteChanges } from "./mutate.billing-route.js";
import {
  assertIncludeGraphStillMatchesSnapshot,
  formatJsonFileValue,
  readRootBoundFileRawIfExists,
  resolveExpectedRootBoundIncludeFile,
  rollbackJsonFileWriteIfUnchanged,
  writeRootBoundJsonFile,
} from "./mutate.include-io.js";
import type { ConfigMutationIO } from "./mutate.io.types.js";
import {
  assertBaseHashMatches,
  assertExpectedConfigPathMatches,
  readConfigSnapshotForMutation,
} from "./mutate.snapshot.js";
import { ConfigMutationConflictError } from "./mutation-conflict.js";
import type { ConfigMutationBase } from "./mutation-types.js";
import { resolveConfigPath } from "./paths.js";
import {
  finalizeRuntimeSnapshotWrite,
  hasManagedRuntimeConfigWriteOwner,
  getRuntimeConfigSnapshot,
  getRuntimeConfigSnapshotRefreshHandler,
  getRuntimeConfigSourceSnapshot,
  preflightManagedRuntimeConfigWrite,
  preflightRuntimeSnapshotWrite,
  resolveConfigWriteAfterWrite,
  resolveConfigWriteFollowUp,
  type ConfigWriteAfterWrite,
  type ConfigWriteFollowUp,
  type RuntimeConfigWritePreparedCandidate,
} from "./runtime-snapshot.js";
import { projectLegacyRuntimeConfigWrite } from "./runtime-source-projection.js";
import {
  copyRuntimeConfigWriteApplication,
  publishRuntimeConfigWrite,
} from "./runtime-write-application.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "./types.js";
import { validateConfigObjectWithPlugins } from "./validation.js";
import { createConfigWriteAuthorityGuard, mergeConfigWriteOptions } from "./write-authority.js";
import {
  captureConfigWriteLockGuard,
  markActiveConfigMutationPath,
  withConfigWriteLock,
} from "./write-lock.js";

const DEFAULT_CONFIG_MUTATION_RETRY_ATTEMPTS = 5;

export { ConfigMutationConflictError } from "./mutation-conflict.js";
export type { ConfigMutationIO } from "./mutate.io.types.js";

export type ConfigReplaceResult = {
  path: string;
  previousHash: string | null;
  snapshot: ConfigFileSnapshot;
  nextConfig: OpenClawConfig;
  persistedHash: string | null;
  persistedSourceConfig?: OpenClawConfig;
  afterWrite: ConfigWriteAfterWrite;
  followUp: ConfigWriteFollowUp;
  /** Billing-route moves this write made; the commit already logged them. */
  billingRouteWarnings?: string[];
};

type ConfigMutationWriteResult = Omit<ConfigWriteResult, "persistedHash"> & {
  persistedHash: string | null;
};

export type ConfigMutationContext = {
  snapshot: ConfigFileSnapshot;
  previousHash: string | null;
  attempt: number;
};

export type ConfigTransformResult<T> = {
  nextConfig: OpenClawConfig;
  result?: T;
};

export type ConfigMutationCommitParams = {
  nextConfig: OpenClawConfig;
  snapshot: ConfigFileSnapshot;
  baseHash?: string;
  writeOptions?: ConfigWriteOptions;
  afterWrite: ConfigWriteAfterWrite;
  io?: ConfigMutationIO;
};

export type ConfigMutationCommitResult = {
  config: OpenClawConfig;
  persistedHash: string | null;
  persistedSourceConfig?: OpenClawConfig;
  afterWrite?: ConfigWriteAfterWrite;
};

export type ConfigMutationCommit = (
  params: ConfigMutationCommitParams,
) => Promise<ConfigMutationCommitResult>;

export type TransformConfigFileParams<T> = {
  base?: ConfigMutationBase;
  baseHash?: string;
  afterWrite?: ConfigWriteOptions["afterWrite"];
  writeOptions?: ConfigWriteOptions;
  io?: ConfigMutationIO;
  commit?: ConfigMutationCommit;
  transform: (
    currentConfig: OpenClawConfig,
    context: ConfigMutationContext,
    // Read-time env stays with host transforms, outside public mutation callbacks.
    preservation: Pick<ConfigWriteOptions, "envSnapshotForRestore">,
  ) => Promise<ConfigTransformResult<T>> | ConfigTransformResult<T>;
};

export type TransformConfigFileWithRetryParams<T> = TransformConfigFileParams<T> & {
  maxAttempts?: number;
};

export type ConfigMutationResult<T> = ConfigReplaceResult & {
  result: T | undefined;
  attempts: number;
};

type ConfigMutationOwnership = Pick<
  ConfigWriteOptions,
  "expectedConfigPath" | "ownedConfigPathForWrite" | "assertConfigPathForWrite"
>;

/** Serialize config writers without requiring a schema-valid snapshot. */
export async function withConfigMutationLock<T>(
  params: { io?: ConfigMutationIO; lockPath?: string; assertCurrent?: () => void },
  fn: () => Promise<T>,
): Promise<T> {
  const assertCurrent = params.assertCurrent;
  assertCurrent?.();
  return params.io
    ? await fn()
    : await withConfigWriteLock(
        params.lockPath ?? resolveConfigPath(),
        fn,
        undefined,
        assertCurrent,
      );
}

function mergeConfigMutationWriteOptions(
  prepared: ConfigWriteOptions,
  caller?: ConfigWriteOptions,
): ConfigWriteOptions {
  return copyRuntimeConfigWriteApplication(caller, mergeConfigWriteOptions(prepared, caller));
}

function createConfigMutationOwnership(
  prepared: Awaited<ReturnType<typeof readConfigSnapshotForMutation>>,
  writeOptions?: ConfigWriteOptions,
): ConfigMutationOwnership {
  const mergedWriteOptions = mergeConfigMutationWriteOptions(prepared.writeOptions, writeOptions);
  return {
    expectedConfigPath: mergedWriteOptions.expectedConfigPath ?? prepared.snapshot.path,
    ownedConfigPathForWrite: mergedWriteOptions.ownedConfigPathForWrite,
    assertConfigPathForWrite: mergedWriteOptions.assertConfigPathForWrite,
  };
}

async function withConfigMutationSnapshotLock<T>(
  writeOptions: ConfigWriteOptions | undefined,
  fn: (prepared: Awaited<ReturnType<typeof readConfigSnapshotForMutation>>) => Promise<T>,
): Promise<T> {
  let lockPath = path.resolve(writeOptions?.ownedConfigPathForWrite ?? resolveConfigPath());
  for (let attempt = 0; attempt < 3; attempt += 1) {
    writeOptions?.assertConfigPathForWrite?.();
    const outcome = await withConfigMutationLock(
      { lockPath, assertCurrent: writeOptions?.assertCurrent },
      async () => {
        const prepared = await readConfigSnapshotForMutation({
          ownedConfigPathForWrite: writeOptions?.ownedConfigPathForWrite,
          writeOptions,
        });
        captureConfigWriteLockGuard(lockPath)?.();
        writeOptions?.assertConfigPathForWrite?.();
        const preparedPath = path.resolve(prepared.snapshot.path);
        if (preparedPath !== lockPath) {
          return { done: false as const, lockPath: preparedPath };
        }
        return { done: true as const, value: await fn(prepared) };
      },
    );
    if (outcome.done) {
      return outcome.value;
    }
    lockPath = outcome.lockPath;
  }
  throw new ConfigMutationConflictError("config path changed repeatedly while acquiring lock", {
    retryable: false,
  });
}

/**
 * Run a multi-phase operation under the canonical cross-process write lock.
 * Nested mutation helpers are reentrant through activeConfigMutationLocks.
 */
export async function withConfigMutationExclusive<T>(
  fn: (config: OpenClawConfig) => Promise<T>,
): Promise<T> {
  return await withConfigMutationSnapshotLock(undefined, (prepared) =>
    fn(prepared.snapshot.sourceConfig),
  );
}

/**
 * One include-owned write decision for the guarded writer and Doctor's
 * eligibility check; a split decision lets Doctor advertise an include write
 * that the writer then declines. Null means the write belongs to the root writer.
 */
function resolveIncludeOwnedWriteCandidate(params: {
  snapshot: ConfigFileSnapshot;
  nextConfig: OpenClawConfig;
  writeOptions?: ConfigWriteOptions;
  io?: ConfigMutationIO;
}): (IncludeWriteBoundary & { nextConfig: OpenClawConfig }) | null {
  // Root-owned migration markers and roster format cannot travel in an include-only commit.
  if (
    params.writeOptions?.persistCanonicalAgentRoster === true ||
    hasWebhookMigrationProgress(params.snapshot.sourceConfig, params.nextConfig)
  ) {
    return null;
  }
  const projection = {
    inputBasis:
      params.writeOptions?.inputBase === "source"
        ? { kind: "source" as const, config: params.snapshot.sourceConfig }
        : undefined,
    runtimeConfig: params.snapshot.runtimeConfig,
    sourceConfig: params.snapshot.sourceConfig,
    nextConfig:
      !params.io && params.writeOptions?.inputBase === undefined
        ? projectLegacyRuntimeConfigWrite(params.nextConfig)
        : params.nextConfig,
    unsetPaths: resolveManagedUnsetPathsForWrite(params.writeOptions?.unsetPaths),
    explicitSetPaths: params.writeOptions?.explicitSetPaths,
    explicitSetValueSource: params.writeOptions?.explicitSetValueSource ?? params.nextConfig,
  };
  // Select includes from authored changes; custom IO retains its own runtime projection.
  // Apply explicit values before removals; provenance still owns the destination below.
  const requestedConfig = applyUnsetPathsForWrite(
    injectExplicitlySetPaths({
      ...projection,
      valueSource: projection.explicitSetValueSource,
      persistedCandidate: projectConfigWriteSource(projection),
    }) as OpenClawConfig, // SAFETY: Projection and path edits preserve the config object.
    projection.unsetPaths,
  );
  const values = prepareConfigWriteValues({
    snapshot: params.snapshot,
    nextConfig: requestedConfig,
    writeOptions: params.writeOptions,
    env: params.io?.env ?? process.env,
    explicitSetPaths: params.writeOptions?.explicitSetPaths,
  });
  const nextConfig = projectIncludeModelPolicyWrite({
    config: values.authoredConfig,
    previousConfig: params.snapshot.sourceConfig,
    explicitSetPaths: params.writeOptions?.explicitSetPaths,
  });
  let changed = collectChangedConfigPaths(values.authoredSourceConfig, nextConfig);
  if (changed.paths.length === 0 && !changed.rootChanged && nextConfig !== values.authoredConfig) {
    // A policy deletion can normalize to an already-empty policy. Its original
    // destination still owns the successful semantic no-op.
    changed = collectChangedConfigPaths(values.authoredSourceConfig, values.authoredConfig);
  }
  if (changed.rootChanged || changed.paths.length === 0) {
    return null;
  }
  const boundary =
    params.snapshot.includeProvenance === undefined
      ? getLegacyTopLevelIncludeBoundary({ snapshot: params.snapshot, changed })
      : resolveIncludeWriteBoundary({ provenance: params.snapshot.includeProvenance, changed });
  // A removed section belongs to the root writer, never a rewrite from an absent value.
  if (!boundary || getConfigValueAtPath(nextConfig, boundary.boundaryPath) === undefined) {
    return null;
  }
  // Explicit local overrides belong beside the include, not in its shared source.
  if (
    params.writeOptions?.allowIncludeAncestorExplicitSetPaths &&
    params.writeOptions.explicitSetPaths?.some(
      (segments) =>
        segments.length > boundary.boundaryPath.length &&
        boundary.boundaryPath.every((part, index) => part === segments[index]),
    )
  ) {
    return null;
  }
  return { nextConfig, ...boundary, includePath: path.normalize(boundary.includePath) };
}

/**
 * Resolve the authored $include file that solely owns every changed path of this
 * write. Callers that add root-level metadata before persisting (Doctor wizard
 * state) must consult this first: an extra root key would push the change set
 * outside the boundary and force the guarded root writer to reject the write.
 */
export function resolveConfigIncludeWriteBoundary(params: {
  snapshot: ConfigFileSnapshot;
  nextConfig: OpenClawConfig;
  persistCanonicalAgentRoster?: boolean;
  explicitSetPaths?: ConfigWriteOptions["explicitSetPaths"];
}): IncludeWriteBoundary | null {
  const includeWrite = resolveIncludeOwnedWriteCandidate({
    snapshot: params.snapshot,
    nextConfig: params.nextConfig,
    writeOptions: {
      inputBase: "source",
      persistCanonicalAgentRoster: params.persistCanonicalAgentRoster,
      explicitSetPaths: params.explicitSetPaths,
    },
  });
  // Eligibility must match the guarded writer: a canonical external target is
  // rejected there, so it must classify as manual repair rather than eligible.
  return includeWrite &&
    isInternalIncludeWriteTarget({
      configPath: params.snapshot.path,
      includePath: includeWrite.includePath,
    })
    ? { boundaryPath: includeWrite.boundaryPath, includePath: includeWrite.includePath }
    : null;
}

export function configRepairMountRefusal(
  configPath: string,
  includeTarget?: string,
): string | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  const rootTarget = fsNode.realpathSync(configPath);
  const mounted = fsNode
    .readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .some((line) => {
      const target = decodeMountInfoPath(line.split(" ")[4] ?? "");
      return target === rootTarget || target === includeTarget;
    });
  return mounted
    ? "Changed config is a single-file mount and cannot be safely restored. Run openclaw doctor --fix before retrying the update. Nothing live was changed."
    : undefined;
}

function snapshotProvesBrokenInclude(snapshot: ConfigFileSnapshot, includePath: string): boolean {
  return (
    !snapshot.valid &&
    snapshot.issues.some(
      (issue) =>
        /Failed to (?:read|parse) include file:/.test(issue.message) &&
        issue.message.includes(includePath),
    )
  );
}

async function tryWriteIncludeOwnedConfigMutation(params: {
  snapshot: ConfigFileSnapshot;
  nextConfig: OpenClawConfig;
  deferredPluginMigrations?: readonly DeferredPluginMigration[];
  afterWrite?: ConfigWriteOptions["afterWrite"];
  writeOptions?: ConfigWriteOptions;
  io?: ConfigMutationIO;
}): Promise<ConfigMutationWriteResult | null> {
  const includeWrite = resolveIncludeOwnedWriteCandidate({
    snapshot: params.snapshot,
    nextConfig: params.nextConfig,
    writeOptions: params.writeOptions,
    io: params.io,
  });
  if (!includeWrite) {
    return null;
  }
  const { nextConfig, boundaryPath, includePath } = includeWrite;
  const rootGuard = captureConfigWriteLockGuard(params.snapshot.path);
  const assertOwner = createConfigWriteAuthorityGuard(
    params.writeOptions?.assertCurrent,
    rootGuard,
  );
  assertOwner();

  const writeEnv = params.io?.env ?? process.env;
  const allowedRoots: readonly string[] = [];
  const expectedIncludeTarget = params.writeOptions?.includeFileTargetsForWrite?.[includePath];
  if (!expectedIncludeTarget) {
    throw new ConfigMutationConflictError("included config target changed since last load");
  }
  const assertConfigPathForWrite = params.writeOptions?.assertConfigPathForWrite;
  if (!assertConfigPathForWrite) {
    return null;
  }
  assertConfigPathForWrite();
  const configRoot = await fs.realpath(path.dirname(params.snapshot.path));
  assertOwner();
  if (!isPathInside(configRoot, expectedIncludeTarget)) {
    throw new Error(
      `Config mutation cannot update external $include target ${includePath}; edit the included file directly or move it under the config directory.`,
    );
  }
  // Include sources can be shared by different root configs. Participate in
  // their exact canonical target lock through preparation, commit and rollback.
  return await withConfigWriteLock(
    params.snapshot.path,
    () =>
      withConfigWriteLock(
        expectedIncludeTarget,
        async () => {
          const includeGuard = captureConfigWriteLockGuard(expectedIncludeTarget);
          const assertScopedOwner = createConfigWriteAuthorityGuard(assertOwner, includeGuard);
          assertScopedOwner();
          const includeTarget = await resolveExpectedRootBoundIncludeFile({
            configPath: params.snapshot.path,
            includePath,
            allowedRoots,
            expectedAbsolutePath: expectedIncludeTarget,
          });
          assertScopedOwner();
          const previousIncludeRaw = await readRootBoundFileRawIfExists(includeTarget);
          assertScopedOwner();
          const previousIncludeHash = hashConfigIncludeRaw(previousIncludeRaw);
          const expectedIncludeHash = params.writeOptions?.includeFileHashesForWrite?.[includePath];
          if (expectedIncludeHash !== undefined && expectedIncludeHash !== previousIncludeHash) {
            throw new ConfigMutationConflictError("included config changed since last load");
          }
          const envForRestore =
            resolveWriteEnvSnapshotForPath({
              actualConfigPath: params.snapshot.path,
              expectedConfigPath: params.writeOptions?.expectedConfigPath,
              envSnapshotForRestore: params.writeOptions?.envSnapshotForRestore,
            }) ??
            params.io?.env ??
            process.env;
          const snapshotHasBrokenInclude = snapshotProvesBrokenInclude(
            params.snapshot,
            includePath,
          );
          if (
            previousIncludeRaw === null &&
            (!snapshotHasBrokenInclude || expectedIncludeHash === undefined)
          ) {
            throw new ConfigMutationConflictError("included config changed since last load");
          }
          const includedValueToWrite = getConfigValueAtPath(nextConfig, boundaryPath);
          if (previousIncludeRaw !== null) {
            let authoredIncludeValue: unknown;
            let parsedInclude = false;
            try {
              authoredIncludeValue = parseJsonWithJson5Fallback(previousIncludeRaw);
              parsedInclude = true;
            } catch {
              // A validated replacement is the repair path for a malformed include.
              if (!snapshotHasBrokenInclude || expectedIncludeHash === undefined) {
                throw new ConfigMutationConflictError("included config changed since last load");
              }
            }
            if (parsedInclude) {
              if (containsConfigIncludeDirective(authoredIncludeValue)) {
                return null;
              }
              const currentIncludedValue = resolveConfigEnvVars(
                authoredIncludeValue,
                envForRestore,
                {
                  onMissing: () => {},
                },
              );
              // Read-time compatibility migrations can add keys the authored include file
              // does not carry, so compare against the pre-migration source when present.
              const authoredSource =
                params.snapshot.sourceConfigBeforeMigrations ?? params.snapshot.sourceConfig;
              const snapshotIncludedValue = getConfigValueAtPath(authoredSource, boundaryPath);
              if (!isDeepStrictEqual(currentIncludedValue, snapshotIncludedValue)) {
                throw new ConfigMutationConflictError("included config changed since last load");
              }
            }
          }
          const deferRuntimeActivation = hasManagedRuntimeConfigWriteOwner(params.snapshot.path);
          const runtimeEnvBaseline = deferRuntimeActivation
            ? resolveManagedRuntimeEnvBaseline()
            : undefined;
          const runtimeCandidateEnv = runtimeEnvBaseline
            ? createConfigRuntimeEnvBase(runtimeEnvBaseline.sourceConfig, process.env, {
                preservedKeys: GATEWAY_CONFIG_SELECTION_ENV_KEYS,
              })
            : cloneEnvWithPlatformSemantics(writeEnv);
          applyConfigEnvVars(nextConfig, runtimeCandidateEnv);
          const runtimeConfigToWrite = resolveConfigEnvVars(nextConfig, runtimeCandidateEnv, {
            onMissing: () => {},
          }) as OpenClawConfig;
          const validated = validateConfigObjectWithPlugins(runtimeConfigToWrite, {
            ...(params.writeOptions?.skipPluginValidation
              ? { pluginValidation: "skip" as const }
              : {}),
            deferredPluginMigrations: params.deferredPluginMigrations,
          });
          if (!validated.ok) {
            throw createInvalidConfigError(
              params.snapshot.path,
              formatInvalidConfigDetails(validated.issues),
            );
          }

          const runtimeConfigSnapshot = getRuntimeConfigSnapshot();
          const runtimeConfigSourceSnapshot = getRuntimeConfigSourceSnapshot();
          const hadRuntimeSnapshot = Boolean(runtimeConfigSnapshot);
          const hadBothSnapshots = Boolean(runtimeConfigSnapshot && runtimeConfigSourceSnapshot);
          let managedPreparedCandidates = new Map<symbol, RuntimeConfigWritePreparedCandidate>();
          let runtimePreflightResult: unknown;
          if (runtimeEnvBaseline) {
            managedPreparedCandidates = await preflightManagedRuntimeConfigWrite(
              params.snapshot.path,
              runtimeConfigToWrite,
              params.writeOptions?.runtimeRefresh,
            );
            assertManagedRuntimeEnvPublicationCurrent(runtimeEnvBaseline.publication);
          } else {
            runtimePreflightResult = await preflightRuntimeSnapshotWrite({
              nextSourceConfig: runtimeConfigToWrite,
              refreshOptions: params.writeOptions?.runtimeRefresh,
              formatRefreshError: (error) => formatErrorMessage(error),
              createRefreshError: (detail, cause) =>
                new Error(
                  `Config write blocked before committing ${includePath}: active SecretRef resolution failed: ${detail}`,
                  { cause },
                ),
            });
          }
          assertScopedOwner();
          const committedIncludeRaw = formatJsonFileValue(includedValueToWrite);
          const committedIncludeHash = hashConfigIncludeRaw(committedIncludeRaw);
          const callerPreCommit = params.writeOptions?.preCommitRuntimePreflight;
          const assertIncludeGraphForWrite = (includeHash = previousIncludeHash) =>
            assertIncludeGraphStillMatchesSnapshot({
              snapshot: params.snapshot,
              writeOptions: params.writeOptions,
              includePath,
              includeHash,
            });
          let receipt: Awaited<ReturnType<typeof prepareFirstMemoryAgentReceipt>>;
          const pathProof = await writeRootBoundJsonFile({
            env: writeEnv,
            databaseAccess: params.writeOptions?.databaseAccess,
            deferredPluginMigrations: params.deferredPluginMigrations,
            configPath: params.snapshot.path,
            includePath,
            includeBoundaryPath: boundaryPath,
            allowedRoots,
            expectedTargetPath: expectedIncludeTarget,
            value: includedValueToWrite,
            expectedRaw: previousIncludeRaw,
            includeGraph: {
              hashes: {
                ...params.writeOptions?.includeFileHashesForWrite,
                [params.snapshot.path]: hashConfigIncludeRaw(params.snapshot.raw),
              },
              targets: {
                ...params.writeOptions?.includeFileTargetsForWrite,
                [params.snapshot.path]: fsNode.realpathSync.native(params.snapshot.path),
              },
            },
            assertIncludeGraphForWrite,
            assertConfigPathForWrite: () => {
              assertScopedOwner();
              assertConfigPathForWrite();
              if (runtimeEnvBaseline) {
                assertManagedRuntimeEnvPublicationCurrent(runtimeEnvBaseline.publication);
              }
            },
            assertOwnerForRollback: assertScopedOwner,
            beforeCommit: async () => {
              await params.writeOptions?.beforeCommit?.();
              const snapshot = params.snapshot;
              const initialize = params.writeOptions?.initializesFirstMemoryAgent?.() === true;
              if (
                params.writeOptions?.databaseAccess !== "none" &&
                snapshot.raw != null &&
                snapshot.hash &&
                (initialize ||
                  awaitsFirstMemoryAgent(
                    snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig,
                  ))
              ) {
                receipt = await prepareFirstMemoryAgentReceipt({
                  snapshot,
                  nextConfig: coerceConfig(
                    applyMergePatch(
                      snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig,
                      createMergePatch(snapshot.sourceConfig, nextConfig),
                    ),
                  ),
                  previousRevision: snapshot.hash,
                  nextRevision: hashConfigRevision(
                    snapshot.raw,
                    {
                      ...params.writeOptions?.includeFileHashesForWrite,
                      [includePath]: committedIncludeHash,
                    },
                    params.writeOptions?.includeFileTargetsForWrite ?? {},
                  ),
                  initialize,
                  env: writeEnv,
                });
              }
            },
            assertBeforePublish: params.writeOptions?.assertBeforePublish,
            skipOutputLogs: params.writeOptions?.skipOutputLogs,
            preCommitRuntimePreflight: async () => {
              await callerPreCommit?.(runtimeConfigToWrite);
            },
          }).catch(async (error: unknown) => {
            assertScopedOwner();
            if (
              !(error instanceof ConfigWritePostCommitError) ||
              error.rollbackStatus === "restored"
            ) {
              await receipt?.restore();
            }
            throw error;
          });
          const assertPostCommitCurrent = () => {
            pathProof.assertCurrent();
            assertConfigPathForWrite();
          };
          let restorePostWriteEnv: (() => void) | undefined;
          try {
            assertPostCommitCurrent();
            if (runtimeEnvBaseline) {
              assertManagedRuntimeEnvPublicationCurrent(runtimeEnvBaseline.publication);
            }
            if (
              params.writeOptions?.skipRuntimeSnapshotRefresh &&
              !hadRuntimeSnapshot &&
              !getRuntimeConfigSnapshotRefreshHandler()
            ) {
              await receipt?.commit?.();
              return {
                persistedHash: null,
                persistedConfig: runtimeConfigToWrite,
                persistedSourceConfig: runtimeConfigToWrite,
              };
            }

            const refreshed = await withConfigReadEnvChanges(writeEnv, (restore) => {
              restorePostWriteEnv = restore;
              return withConfigWriteLock(
                params.snapshot.path,
                () =>
                  readConfigSnapshotForMutation({
                    ownedConfigPathForWrite: params.snapshot.path,
                    io: params.io,
                    writeOptions: { ...params.writeOptions, observe: false },
                  }),
                writeEnv,
                assertPostCommitCurrent,
              );
            });
            assertPostCommitCurrent();
            const refreshedSnapshot = refreshed.snapshot;
            await assertIncludeGraphForWrite(committedIncludeHash);
            assertPostCommitCurrent();
            assertExpectedConfigPathMatches(refreshedSnapshot, params.snapshot.path);
            const persistedHash = resolveConfigSnapshotHash(refreshedSnapshot);
            if (!refreshedSnapshot.valid) {
              throw createInvalidConfigError(
                params.snapshot.path,
                formatInvalidConfigDetails(refreshedSnapshot.issues),
              );
            }
            if (!persistedHash) {
              throw new Error(
                `No persisted config hash was available after rereading ${params.snapshot.path}.`,
              );
            }

            const notifyCommittedWrite = () => {
              publishRuntimeConfigWrite({
                configPath: params.snapshot.path,
                snapshot: refreshedSnapshot,
                sourceConfig: refreshedSnapshot.sourceConfig,
                previousSourceConfig: params.snapshot.sourceConfig,
                writtenSourceConfig: runtimeConfigToWrite,
                runtimeConfig: refreshedSnapshot.runtimeConfig,
                persistedHash,
                deferRuntimeActivation,
                preparedCandidates: managedPreparedCandidates,
                writeOptions: params.writeOptions,
                afterWrite: params.afterWrite,
              });
            };
            // A managed listener may accept this write and publish its own environment.
            // Check the prepared publication before that owned transition.
            if (runtimeEnvBaseline) {
              assertManagedRuntimeEnvPublicationCurrent(runtimeEnvBaseline.publication);
            }
            await finalizeRuntimeSnapshotWrite({
              assertCurrent: assertPostCommitCurrent,
              nextSourceConfig: refreshedSnapshot.sourceConfig,
              refreshOptions: params.writeOptions?.runtimeRefresh,
              hadBothSnapshots,
              freshConfig: refreshedSnapshot.runtimeConfig,
              notifyCommittedWrite,
              preflightResult: runtimePreflightResult,
              deferRuntimeActivation,
              formatRefreshError: (error) => formatErrorMessage(error),
              createRefreshError: (detail, cause) =>
                new Error(`runtime snapshot refresh failed: ${detail}`, { cause }),
            });
            assertPostCommitCurrent();
            await receipt?.commit?.();
            return {
              persistedHash,
              persistedConfig: refreshedSnapshot.sourceConfig,
              // A later include edit leaves the root hash unchanged; retain this write's intent.
              persistedSourceConfig: runtimeConfigToWrite,
            };
          } catch (error) {
            return await recoverConfigWriteFailure({
              configPath: includeTarget.absolutePath,
              cause: error,
              restoreFile: () =>
                rollbackJsonFileWriteIfUnchanged({
                  target: includeTarget,
                  previousRaw: previousIncludeRaw,
                  committedRaw: committedIncludeRaw,
                  pathProof,
                }),
              restoreEffects: async () => {
                assertScopedOwner();
                await receipt?.restore();
                restorePostWriteEnv?.();
              },
            });
          }
        },
        writeEnv,
        assertOwner,
      ),
    writeEnv,
    assertOwner,
  );
}

export type ConfigReplaceInput =
  | { sourceConfig: OpenClawConfig; nextConfig?: never }
  | { nextConfig: OpenClawConfig; sourceConfig?: never };

type ConfigReplaceParams = ConfigReplaceInput & {
  baseHash?: string;
  snapshot?: ConfigFileSnapshot;
  afterWrite?: ConfigWriteOptions["afterWrite"];
  writeOptions?: ConfigWriteOptions;
  io?: ConfigMutationIO;
};

export async function replaceConfigFile(params: ConfigReplaceParams): Promise<ConfigReplaceResult> {
  params.writeOptions?.assertConfigPathForWrite?.();
  if (!params.snapshot && !params.io) {
    return await withConfigMutationSnapshotLock(
      params.writeOptions,
      async (prepared) =>
        await replaceConfigFileUnlocked({
          ...params,
          snapshot: prepared.snapshot,
          writeOptions: mergeConfigMutationWriteOptions(prepared.writeOptions, params.writeOptions),
        }),
    );
  }
  return await withConfigMutationLock(
    {
      io: params.io,
      lockPath: params.snapshot?.path,
      assertCurrent: params.writeOptions?.assertCurrent,
    },
    async () => await replaceConfigFileUnlocked(params),
  );
}

async function replaceConfigFileUnlocked(
  params: ConfigReplaceParams,
): Promise<ConfigReplaceResult> {
  const prepared = params.snapshot
    ? { snapshot: params.snapshot, writeOptions: params.writeOptions ?? {} }
    : await readConfigSnapshotForMutation({
        io: params.io,
        writeOptions: params.writeOptions,
      });
  const { snapshot, writeOptions } = prepared;
  const mergedWriteOptions = mergeConfigMutationWriteOptions(writeOptions, params.writeOptions);
  const deferredPluginMigrations =
    mergedWriteOptions.databaseAccess === "none"
      ? undefined
      : await readConfigWriteMigrationFacts(snapshot, params.io?.env);
  const nextConfig = preserveDeferredPluginMigrationConfig({
    sourceConfig: snapshot.sourceConfig,
    nextConfig: params.sourceConfig ?? params.nextConfig,
    pending: deferredPluginMigrations ?? [],
    writeOptions: mergedWriteOptions,
  });
  mergedWriteOptions.inputBase = params.sourceConfig ? "source" : mergedWriteOptions.inputBase;
  mergedWriteOptions.assertConfigPathForWrite?.();
  assertExpectedConfigPathMatches(snapshot, mergedWriteOptions.expectedConfigPath);
  assertConfigWriteAllowedInCurrentMode({ configPath: snapshot.path });
  markActiveConfigMutationPath(snapshot.path);
  assertUpdateDoctorConfigInputHash(snapshot.path, hashConfigRaw(snapshot.raw));
  const previousHash = assertBaseHashMatches(snapshot, params.baseHash);
  const afterWrite = resolveConfigWriteAfterWrite(
    params.afterWrite ?? params.writeOptions?.afterWrite,
  );
  let writeResult = await tryWriteIncludeOwnedConfigMutation({
    snapshot,
    nextConfig,
    deferredPluginMigrations,
    afterWrite,
    writeOptions: mergedWriteOptions,
    io: params.io,
  });
  if (writeResult) {
    setDeferredPluginMigrationConfigFacts(writeResult.persistedConfig, deferredPluginMigrations);
  } else {
    const fallbackWriteOptions: ConfigWriteOptions = copyRuntimeConfigWriteApplication(
      mergedWriteOptions,
      {
        baseSnapshot: snapshot,
        ...mergedWriteOptions,
        afterWrite,
      },
    );
    const ioPreCommitRuntimePreflight = params.io
      ? fallbackWriteOptions.preCommitRuntimePreflight
      : undefined;
    if (params.io) {
      fallbackWriteOptions.preCommitRuntimePreflight = async (sourceConfig) => {
        await preflightRuntimeSnapshotWrite({
          nextSourceConfig: sourceConfig,
          refreshOptions: fallbackWriteOptions.runtimeRefresh,
          formatRefreshError: (error) => formatErrorMessage(error),
          createRefreshError: (detail, cause) =>
            new Error(
              `Config write blocked before committing ${snapshot.path}: active SecretRef resolution failed: ${detail}`,
              { cause },
            ),
        });
        await ioPreCommitRuntimePreflight?.(sourceConfig);
      };
    }
    const written = await (params.io?.writeConfigFile ?? writeConfigFile)(
      nextConfig,
      fallbackWriteOptions,
    );
    const committed = written?.[configWriteCommittedSnapshot];
    writeResult = {
      persistedHash:
        committed?.hash ??
        (written && !containsConfigIncludeDirective(written.persistedConfig)
          ? written.persistedHash
          : null),
      persistedConfig: committed?.sourceConfig ?? written?.persistedConfig ?? nextConfig,
      persistedSourceConfig: written?.persistedSourceConfig,
    };
  }
  // Auth stores may live in the database; writes that may not touch it skip the comparison.
  // Doctor compares its own repairs once the auth stores are migrated, and reports them itself.
  const billingRouteWarnings =
    mergedWriteOptions.databaseAccess === "none" || mergedWriteOptions.auditOrigin === "doctor"
      ? []
      : await reportCommittedBillingRouteChanges({
          before: snapshot.sourceConfig,
          after: nextConfig,
        });
  return {
    path: snapshot.path,
    previousHash,
    snapshot,
    nextConfig: writeResult.persistedConfig,
    persistedHash: writeResult.persistedHash,
    persistedSourceConfig: writeResult.persistedSourceConfig,
    afterWrite,
    followUp: resolveConfigWriteFollowUp(afterWrite),
    billingRouteWarnings,
  };
}

async function commitPreparedConfigMutation(
  params: ConfigMutationCommitParams,
): Promise<ConfigMutationCommitResult> {
  const result = await replaceConfigFileUnlocked({
    nextConfig: params.nextConfig,
    snapshot: params.snapshot,
    baseHash: params.baseHash,
    writeOptions: copyRuntimeConfigWriteApplication(params.writeOptions, {
      ...params.writeOptions,
      afterWrite: params.afterWrite,
    }),
    io: params.io,
  });
  return {
    config: result.nextConfig,
    persistedHash: result.persistedHash,
    persistedSourceConfig: result.persistedSourceConfig,
    afterWrite: result.afterWrite,
  };
}

async function transformConfigFileAttempt<T>(
  params: TransformConfigFileParams<T>,
  attempt: number,
  ownership?: ConfigMutationOwnership,
  prepared?: Awaited<ReturnType<typeof readConfigSnapshotForMutation>>,
): Promise<ConfigMutationResult<T>> {
  ownership?.assertConfigPathForWrite?.();
  const { snapshot, writeOptions } =
    prepared ??
    (await readConfigSnapshotForMutation({
      ...(ownership?.ownedConfigPathForWrite
        ? { ownedConfigPathForWrite: ownership.ownedConfigPathForWrite }
        : {}),
      io: params.io,
      writeOptions: params.writeOptions,
    }));
  let mergedWriteOptions = mergeConfigMutationWriteOptions(writeOptions, params.writeOptions);
  if (ownership) {
    if (ownership.expectedConfigPath === undefined) {
      ownership.expectedConfigPath = mergedWriteOptions.expectedConfigPath ?? snapshot.path;
      ownership.ownedConfigPathForWrite = mergedWriteOptions.ownedConfigPathForWrite;
      ownership.assertConfigPathForWrite = mergedWriteOptions.assertConfigPathForWrite;
    }
    mergedWriteOptions = copyRuntimeConfigWriteApplication(mergedWriteOptions, {
      ...mergedWriteOptions,
      expectedConfigPath: ownership.expectedConfigPath,
      ...(ownership.ownedConfigPathForWrite
        ? { ownedConfigPathForWrite: ownership.ownedConfigPathForWrite }
        : {}),
      ...(ownership.assertConfigPathForWrite
        ? { assertConfigPathForWrite: ownership.assertConfigPathForWrite }
        : {}),
    });
  }
  mergedWriteOptions.assertConfigPathForWrite?.();
  assertExpectedConfigPathMatches(snapshot, mergedWriteOptions.expectedConfigPath);
  assertConfigWriteAllowedInCurrentMode({ configPath: snapshot.path });
  markActiveConfigMutationPath(snapshot.path);
  const previousHash = assertBaseHashMatches(snapshot, params.baseHash);
  const baseConfig = params.base === "runtime" ? snapshot.runtimeConfig : snapshot.sourceConfig;
  mergedWriteOptions.inputBase = params.base ?? "source";
  const afterWrite = resolveConfigWriteAfterWrite(
    params.afterWrite ?? params.writeOptions?.afterWrite,
  );
  const transformed = await params.transform(
    baseConfig,
    { snapshot, previousHash, attempt },
    { envSnapshotForRestore: writeOptions.envSnapshotForRestore },
  );
  const committed = await (params.commit ?? commitPreparedConfigMutation)({
    nextConfig: transformed.nextConfig,
    snapshot,
    ...(previousHash !== null ? { baseHash: previousHash } : {}),
    writeOptions: mergedWriteOptions,
    afterWrite,
    io: params.io,
  });
  const committedAfterWrite = committed.afterWrite ?? afterWrite;
  return {
    path: snapshot.path,
    previousHash,
    snapshot,
    nextConfig: committed.config,
    persistedHash: committed.persistedHash,
    persistedSourceConfig: committed.persistedSourceConfig,
    result: transformed.result,
    attempts: attempt + 1,
    afterWrite: committedAfterWrite,
    followUp: resolveConfigWriteFollowUp(committedAfterWrite),
  };
}

async function runConfigTransform<T>(
  params: TransformConfigFileWithRetryParams<T>,
  retry = false,
): Promise<ConfigMutationResult<T>> {
  params.writeOptions?.assertConfigPathForWrite?.();
  const maxAttempts = retry ? (params.maxAttempts ?? DEFAULT_CONFIG_MUTATION_RETRY_ATTEMPTS) : 1;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error("Config mutation maxAttempts must be a positive integer.");
  }
  const runWithPrepared = async (
    prepared?: Awaited<ReturnType<typeof readConfigSnapshotForMutation>>,
  ) => {
    const ownership = prepared
      ? createConfigMutationOwnership(prepared, params.writeOptions)
      : retry
        ? {}
        : undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await transformConfigFileAttempt(
          params,
          attempt,
          ownership,
          attempt === 0 ? prepared : undefined,
        );
      } catch (err) {
        if (
          err instanceof ConfigMutationConflictError &&
          err.retryable &&
          attempt < maxAttempts - 1
        ) {
          continue;
        }
        throw err;
      }
    }
    throw new Error("Config mutation retry loop exhausted unexpectedly.");
  };
  if (!params.io) {
    return await withConfigMutationSnapshotLock(params.writeOptions, runWithPrepared);
  }
  return await withConfigMutationLock(
    { io: params.io, assertCurrent: params.writeOptions?.assertCurrent },
    async () => await runWithPrepared(),
  );
}

export async function transformConfigFile<T = void>(
  params: TransformConfigFileParams<T>,
): Promise<ConfigMutationResult<T>> {
  return await runConfigTransform(params);
}

export async function transformConfigFileWithRetry<T = void>(
  params: TransformConfigFileWithRetryParams<T>,
): Promise<ConfigMutationResult<T>> {
  return await runConfigTransform(params, true);
}

type MutateConfigFileParams<T> = Omit<TransformConfigFileParams<T>, "transform" | "commit"> & {
  mutate: (draft: OpenClawConfig, context: ConfigMutationContext) => Promise<T | void> | T | void;
};

function configMutationTransform<T>(
  params: MutateConfigFileParams<T>,
): TransformConfigFileParams<T> {
  return {
    base: params.base,
    baseHash: params.baseHash,
    afterWrite: params.afterWrite,
    writeOptions: params.writeOptions,
    io: params.io,
    transform: async (currentConfig, context) => {
      const draft = structuredClone(currentConfig);
      const result = (await params.mutate(draft, context)) as T | undefined;
      return { nextConfig: draft, result };
    },
  };
}

export async function mutateConfigFile<T = void>(
  params: MutateConfigFileParams<T>,
): Promise<ConfigMutationResult<T>> {
  return await transformConfigFile(configMutationTransform(params));
}

export async function mutateConfigFileWithRetry<T = void>(
  params: MutateConfigFileParams<T>,
): Promise<ConfigMutationResult<T>> {
  return await transformConfigFileWithRetry<T>(configMutationTransform(params));
}
