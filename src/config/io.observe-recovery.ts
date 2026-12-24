import { randomUUID } from "node:crypto";
import type fs from "node:fs";
import path from "node:path";
import { replaceFileAtomic, replaceFileAtomicSync } from "@openclaw/fs-safe/atomic";
import JSON5 from "json5";
import { publishFileExclusive } from "../infra/directory-durability.js";
import { hasErrnoCode } from "../infra/errno.js";
import { pathMayExistSync } from "../infra/path-existence.js";
import { stateRootDirectoryMode } from "../infra/private-dir-mode.js";
import {
  enqueueConfigAuditRecord,
  captureConfigAuditAppender,
  createConfigObserveAuditRecord,
} from "./io.audit.js";
import {
  persistBoundedClobberedConfigSnapshot,
  persistBoundedClobberedConfigSnapshotSync,
} from "./io.clobber-snapshot.js";
import {
  captureConfigHealthStateStore,
  readConfigHealthStateFromStore,
  patchConfigHealthEntryToStore,
} from "./io.health-state.js";
import type { ConfigHealthSnapshot } from "./io.health-state.types.js";
import {
  createConfigRecoveryStatEffect,
  createConfigBackupMissingEffect,
  createConfigBackupReadEffect,
  commitConfigRecoveryFile,
  createConfigRecoverySourceGuard,
  type ConfigRecoveryEffect,
} from "./io.observe-recovery-effects.js";
import {
  createConfigHealthFingerprint,
  extractRestoreErrorDetails,
  readConfigHealthEntry,
} from "./io.observe-state.js";
import { resolveConfigObserveSuspiciousReasons } from "./io.observe-suspicious.js";
import { hashConfigRaw, resolveGatewayMode } from "./io.read-helpers.js";
import type { ConfigSnapshotReadMeasure, NormalizedConfigIoDeps } from "./io.read.types.js";
import type {
  AcceptConfigRecoveryCandidate,
  ConfigRecoveryCandidate,
  ConfigRecoveryCandidatePreparation,
  PrepareConfigRecoveryCandidate,
} from "./io.types.js";
import {
  captureConfigRootWriteTarget,
  chmodConfigBestEffort,
  chmodConfigBestEffortSync,
  resolveConfigWriteDirectory,
} from "./io.write-safety.js";
import { formatConfigIssueSummary } from "./issue-format.js";
import { warnIfJSON5CommentsWillBeStripped } from "./json5-comments.js";
import { ConfigMutationConflictError } from "./mutation-conflict.js";
import { resolveIsConfigReadOnly } from "./paths.js";
import {
  collectPollutedSecretPlaceholders,
  isPluginLocalInvalidConfigSnapshot,
  shouldAttemptLastKnownGoodRecovery,
} from "./recovery-policy.js";
import type { ConfigFileSnapshot } from "./types.openclaw.js";

export type ObserveRecoveryDeps = Pick<NormalizedConfigIoDeps, "fs" | "env" | "homedir"> & {
  logger: Pick<typeof console, "warn">;
};

type ConfigRecoveryParams = {
  deps: ObserveRecoveryDeps;
  configPath: string;
  raw: string | null;
  parsed: unknown;
  prepareBackup: PrepareConfigRecoveryCandidate;
  prepareBackupAsync?: (
    candidate: ConfigRecoveryCandidate,
  ) => Promise<ConfigRecoveryCandidatePreparation>;
  acceptCandidate?: AcceptConfigRecoveryCandidate;
  assertCurrent?: () => void;
  allowBackupRecovery?: () => Promise<boolean>;
  measure?: ConfigSnapshotReadMeasure;
  intent?: "doctor-repair";
};

type ConfigReadRecoveryParams = ConfigRecoveryParams & { raw: string };
type ConfigReadRecoveryResult = Pick<ConfigRecoveryCandidate, "raw" | "parsed">;

async function publishMissingConfig(params: {
  fs: typeof fs;
  publicationPath: string;
  configPath: string;
  backupPath: string;
  content: string;
  mode: number;
  assertCurrent: () => void;
}): Promise<void> {
  const {
    fs: ioFs,
    publicationPath,
    configPath,
    backupPath,
    content,
    mode,
    assertCurrent,
  } = params;
  const tempPath = path.join(
    path.dirname(publicationPath),
    `.openclaw-recovery-${randomUUID()}.tmp`,
  );
  assertCurrent();
  const temp = await ioFs.promises.open(tempPath, "wx", mode);
  try {
    try {
      await temp.writeFile(content);
      await temp.sync();
    } finally {
      await temp.close();
    }
    assertCurrent();
    try {
      const publication = {
        sourcePath: tempPath,
        targetPath: publicationPath,
        expectedSourceIdentity: await ioFs.promises.lstat(tempPath, { bigint: true }),
      };
      try {
        await publishFileExclusive({ ...publication, strategy: "rename-noreplace" });
      } catch (error) {
        if (!hasErrnoCode(error, "helper-unavailable") || pathMayExistSync(publicationPath)) {
          throw error;
        }
        await publishFileExclusive({ ...publication, strategy: "link-required" });
      }
    } catch (error) {
      if (!pathMayExistSync(publicationPath)) {
        throw new Error(
          `Could not restore config from ${backupPath} to ${configPath}. Copy the backup to the config path manually, then run "openclaw doctor --fix" again. To start over instead, run "openclaw reset --scope config".`,
          { cause: error },
        );
      }
      if (hasErrnoCode(error, "EEXIST") || hasErrnoCode(error, "already-exists")) {
        throw new ConfigMutationConflictError(
          "config recovery target appeared during publication",
          {
            retryable: false,
          },
        );
      }
      throw error;
    }
  } finally {
    await ioFs.promises.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

function createRecoveryCommitEffect(params: {
  deps: ObserveRecoveryDeps;
  configPath: string;
  raw: string;
  missingSourceBackupPath?: string;
  beforeCommit?: () => void;
}): ConfigRecoveryEffect<void> {
  const { path: publicationPath, pathProof } = captureConfigRootWriteTarget(
    params.configPath,
    params.deps.fs,
  );
  const options = {
    filePath: publicationPath,
    content: params.raw,
    allowDrvfsRenameRecovery: true,
    dirMode:
      stateRootDirectoryMode(
        path.dirname(publicationPath),
        resolveConfigWriteDirectory(params.configPath, publicationPath, params.deps).path,
      ) ?? 0o700,
    mode: 0o600,
    tempPrefix: path.basename(params.configPath),
    fileSystem: params.deps.fs,
    assertBeforeMutation: pathProof.assertCurrent,
  };
  return {
    sync: () => {
      params.beforeCommit?.();
      replaceFileAtomicSync(options);
    },
    async: (health) =>
      commitConfigRecoveryFile({
        health,
        beforeCommit: params.beforeCommit,
        write: (assertCurrent) => {
          if (params.missingSourceBackupPath) {
            return publishMissingConfig({
              fs: params.deps.fs,
              publicationPath,
              configPath: params.configPath,
              backupPath: params.missingSourceBackupPath,
              content: params.raw,
              mode: options.mode,
              assertCurrent: () => {
                assertCurrent();
                pathProof.assertCurrent();
              },
            });
          }
          return replaceFileAtomic({
            ...options,
            copyFallbackOnPermissionError: false,
            fileSystem: {
              promises: {
                ...params.deps.fs.promises,
                rename: (source: fs.PathLike, destination: fs.PathLike) => {
                  assertCurrent();
                  return params.deps.fs.promises.rename(source, destination);
                },
              },
            },
          });
        },
      }),
  };
}

function parseBackupConfigRaw(backupRaw: string): { parsed: unknown } | null {
  try {
    return { parsed: JSON5.parse(backupRaw) };
  } catch {
    return null;
  }
}

export async function maybeRecoverSuspiciousConfigRead(
  params: ConfigReadRecoveryParams,
): Promise<ConfigReadRecoveryResult> {
  const health = captureConfigHealthStateStore(
    params.deps,
    params.configPath,
    params.assertCurrent,
  );
  return await runConfigRecoveryAsync(
    recoverSuspiciousConfigRead(params),
    health,
    captureConfigAuditAppender(params.deps, params.assertCurrent),
    params.assertCurrent,
  );
}

async function runConfigRecoveryAsync<T>(
  recovery: ConfigRecoveryOperation<T>,
  health: ReturnType<typeof captureConfigHealthStateStore>,
  appendAudit: ReturnType<typeof captureConfigAuditAppender>,
  assertCurrent?: () => void,
): Promise<T> {
  assertCurrent?.();
  let step = recovery.next();
  while (!step.done) {
    try {
      assertCurrent?.();
      const value = await step.value.async(health, appendAudit);
      assertCurrent?.();
      step = recovery.next(value);
    } catch (error) {
      assertCurrent?.();
      try {
        health.assertCurrent();
      } catch {
        throw error;
      }
      step = recovery.throw(error);
    }
  }
  return step.value;
}

export function maybeRecoverSuspiciousConfigReadSync(
  params: ConfigReadRecoveryParams,
): ConfigReadRecoveryResult {
  const recovery = recoverSuspiciousConfigRead(params);
  let step = recovery.next();
  while (!step.done) {
    try {
      step = recovery.next(step.value.sync());
    } catch (error) {
      step = recovery.throw(error);
    }
  }
  return step.value;
}

type ConfigRecoveryOperation<T> = Generator<ConfigRecoveryEffect<unknown>, T, unknown>;
type SuspiciousConfigRecoveryPlan = {
  candidate: ConfigReadRecoveryResult;
  backupPath: string;
  assertBackupUnchanged: () => void;
  apply: (
    beforeCommit?: () => void,
  ) => ConfigRecoveryOperation<{ restored: boolean; error: unknown }>;
};

export async function prepareSuspiciousConfigRead(params: ConfigRecoveryParams): Promise<{
  candidate: ConfigReadRecoveryResult;
  backupPath: string;
  assertBackupUnchanged: () => void;
  apply: (beforeCommit?: () => void) => Promise<void>;
} | null> {
  const health = captureConfigHealthStateStore(
    params.deps,
    params.configPath,
    params.assertCurrent,
  );
  const appendAudit = captureConfigAuditAppender(params.deps, params.assertCurrent);
  const plan = await runConfigRecoveryAsync(
    planSuspiciousConfigRead(params, true),
    health,
    appendAudit,
  );
  return (
    plan && {
      candidate: plan.candidate,
      backupPath: plan.backupPath,
      assertBackupUnchanged: plan.assertBackupUnchanged,
      apply: async (beforeCommit) => {
        const result = await runConfigRecoveryAsync(plan.apply(beforeCommit), health, appendAudit);
        if (!result.restored) {
          throw result.error;
        }
      },
    }
  );
}

function* recoverSuspiciousConfigRead(
  params: ConfigReadRecoveryParams,
): ConfigRecoveryOperation<ConfigReadRecoveryResult> {
  const { raw, parsed } = params;
  const plan = yield* planSuspiciousConfigRead(params);
  if (!plan) {
    return { raw, parsed };
  }
  if (params.allowBackupRecovery) {
    const allowed = (yield {
      sync: () => true,
      async: () => params.allowBackupRecovery?.() ?? true,
    }) as boolean;
    if (!allowed) {
      return { raw, parsed };
    }
  }
  const applied = yield* plan.apply();
  return applied.error instanceof ConfigMutationConflictError ? { raw, parsed } : plan.candidate;
}

function* planSuspiciousConfigRead(
  params: ConfigRecoveryParams,
  requireIdentity = false,
): ConfigRecoveryOperation<SuspiciousConfigRecoveryPlan | null> {
  const { deps, configPath, raw, parsed } = params;
  if (resolveIsConfigReadOnly(deps.env) || resolveGatewayMode(parsed)) {
    return null;
  }
  const rotatingBackupPath = `${configPath}.bak`;
  const doctorRepair = params.intent === "doctor-repair";
  if (raw === null && deps.fs.lstatSync(configPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return null;
  }
  const backupMissing = yield createConfigBackupMissingEffect(deps, rotatingBackupPath);
  if (backupMissing && !doctorRepair) {
    return null;
  }
  const stat = (
    raw === null ? null : yield createConfigRecoveryStatEffect(deps, configPath, requireIdentity)
  ) as fs.Stats | null;
  const now = new Date().toISOString();
  const current = createConfigHealthFingerprint({
    raw,
    parsed,
    stat,
    observedAt: now,
  });
  const healthSnapshot = (yield {
    sync: () => ({ state: readConfigHealthStateFromStore(deps), basis: null }),
    async: (health) =>
      params.measure
        ? params.measure("config.recovery.health-read", () => health.read())
        : health.read(),
  }) as ConfigHealthSnapshot; // SAFETY: Both effect runners return the typed health-owner snapshot.
  const entry = readConfigHealthEntry(healthSnapshot.state, configPath);
  if (raw === null && !entry.lastKnownGood) {
    return null;
  }
  let baselineRaw: string | null = null;
  if (!entry.lastKnownGood && !backupMissing) {
    baselineRaw = (yield createConfigBackupReadEffect(deps, rotatingBackupPath)) as string | null;
  }
  const backupBaseline =
    entry.lastKnownGood ??
    (baselineRaw
      ? createConfigHealthFingerprint({
          raw: baselineRaw,
          parsed: parseBackupConfigRaw(baselineRaw)?.parsed ?? {},
          stat: null,
        })
      : undefined);
  const suspicious = resolveConfigObserveSuspiciousReasons({
    ...current,
    parsed,
    lastObservedSuspiciousSignature: entry.lastObservedSuspiciousSignature,
    lastKnownGood: backupBaseline,
  });
  const suspiciousSignature = `${current.hash}:${suspicious.join(",")}`;
  if (
    suspicious.length === 0 ||
    (!doctorRepair && entry.lastObservedSuspiciousSignature === suspiciousSignature)
  ) {
    return null;
  }
  const lastGoodPath = `${configPath}.last-good`;
  const candidates = [
    ...(!backupMissing ? [rotatingBackupPath] : []),
    ...(doctorRepair && entry.lastPromotedGood?.hash ? [lastGoodPath] : []),
  ];
  let selected:
    | { path: string; original: ConfigRecoveryCandidate; prepared: ConfigRecoveryCandidate }
    | undefined;
  for (const candidatePath of candidates) {
    const candidateRaw =
      (candidatePath === rotatingBackupPath ? baselineRaw : null) ??
      ((yield createConfigBackupReadEffect(deps, candidatePath)) as string | null);
    if (!candidateRaw) {
      continue;
    }
    const candidateParse = parseBackupConfigRaw(candidateRaw);
    if (!candidateParse) {
      continue;
    }
    const candidateHash = hashConfigRaw(candidateRaw);
    const knownHealthy =
      candidateHash === entry.lastKnownGood?.hash || candidateHash === entry.lastPromotedGood?.hash;
    const promotedFallback = candidatePath === lastGoodPath;
    if (promotedFallback) {
      if (candidateHash !== entry.lastPromotedGood?.hash) {
        continue;
      }
    } else if (
      !resolveGatewayMode(candidateParse.parsed) ||
      (doctorRepair && entry.lastKnownGood && !knownHealthy)
    ) {
      continue;
    }
    const original = { raw: candidateRaw, parsed: candidateParse.parsed };
    const prepared = (yield {
      sync: () => params.prepareBackup(original),
      async: () => params.prepareBackupAsync?.(original) ?? params.prepareBackup(original),
    }) as ConfigRecoveryCandidatePreparation;
    if (
      !prepared.ok ||
      ((promotedFallback || raw === null) &&
        collectPollutedSecretPlaceholders(prepared.candidate.parsed).length > 0) ||
      params.acceptCandidate?.(prepared.candidate, candidatePath) === false
    ) {
      continue;
    }
    selected = { path: candidatePath, original, prepared: prepared.candidate };
    break;
  }
  if (!selected) {
    return null;
  }
  const { path: backupPath, original, prepared: preparedCandidate } = selected;
  const backupRaw = original.raw;
  const backupStat = (yield createConfigRecoveryStatEffect(
    deps,
    backupPath,
    requireIdentity,
  )) as fs.Stats | null;
  const backup = createConfigHealthFingerprint({
    raw: backupRaw,
    parsed: original.parsed,
    stat: backupStat,
  });
  const restoredHealth =
    backupPath === lastGoodPath
      ? { lastKnownGood: entry.lastPromotedGood, lastObservedSuspiciousSignature: null }
      : { lastObservedSuspiciousSignature: suspiciousSignature };
  const assertUnchanged = createConfigRecoverySourceGuard(
    deps,
    [
      [configPath, raw, stat],
      [backupPath, backupRaw, backupStat],
    ],
    requireIdentity,
  );
  const assertBackupUnchanged = createConfigRecoverySourceGuard(
    deps,
    [[backupPath, backupRaw, backupStat]],
    requireIdentity,
  );
  return {
    candidate: preparedCandidate,
    backupPath,
    assertBackupUnchanged,
    *apply(beforeCommit) {
      let clobberedPath: string | null = null;
      if (raw !== null) {
        const snapshotParams = { deps, configPath, raw, observedAt: now };
        clobberedPath = (yield {
          sync: () => {
            beforeCommit?.();
            assertUnchanged();
            return persistBoundedClobberedConfigSnapshotSync(snapshotParams);
          },
          async: (health) => {
            beforeCommit?.();
            assertUnchanged();
            health.assertCurrent();
            return persistBoundedClobberedConfigSnapshot(snapshotParams);
          },
        }) as string | null;
        if (clobberedPath === null) {
          const error = new Error(
            `Config backup recovery deferred: ${configPath}; original config snapshot could not be saved. Retry recovery.`,
          );
          deps.logger.warn(error.message);
          return { restored: false, error };
        }
      }
      let restoredFromBackup = false;
      let restoreError: unknown;
      try {
        if (preparedCandidate.raw !== backupRaw) {
          warnIfJSON5CommentsWillBeStripped({
            raw: backupRaw,
            filePath: configPath,
            warn: (message) => deps.logger.warn(message),
          });
        }
        yield createRecoveryCommitEffect({
          deps,
          configPath,
          raw: preparedCandidate.raw,
          missingSourceBackupPath: raw === null ? backupPath : undefined,
          beforeCommit: () => {
            beforeCommit?.();
            assertUnchanged();
          },
        });
        if (raw !== null) {
          const chmodParams = { deps, configPath, context: "backup restore" };
          yield {
            sync: () => chmodConfigBestEffortSync(chmodParams),
            async: () => chmodConfigBestEffort(chmodParams),
          };
        }
        restoredFromBackup = true;
      } catch (error) {
        restoreError = error;
      }
      const restoreErrorDetails = restoredFromBackup
        ? { code: null, message: null }
        : extractRestoreErrorDetails(restoreError);
      const result = restoredFromBackup
        ? "auto-restored from backup"
        : "auto-restore from backup failed";
      const detail =
        !restoredFromBackup && restoreErrorDetails.message
          ? `; ${restoreErrorDetails.message}`
          : "";
      deps.logger.warn(
        `Config ${result}: ${configPath} (${suspicious.join(", ")}${detail}).` +
          (clobberedPath
            ? ` Original config kept at ${clobberedPath}; to undo, stop the Gateway and copy it back to ${configPath} after correcting the reported problem.`
            : ""),
      );
      const audit = {
        env: deps.env,
        homedir: deps.homedir,
        record: createConfigObserveAuditRecord({
          configPath,
          exists: raw !== null,
          valid: restoredFromBackup,
          current,
          suspicious,
          lastKnownGood: entry.lastKnownGood,
          backup,
          clobberedPath,
          restoredFromBackup,
          restoredBackupPath: backupPath,
          restoreErrorCode: restoreErrorDetails.code,
          restoreErrorMessage: restoreErrorDetails.message,
        }),
      };
      yield {
        sync: () => enqueueConfigAuditRecord(audit),
        async: (_health, appendAudit) => appendAudit(audit.record),
      };
      if (restoredFromBackup) {
        yield {
          sync: () => patchConfigHealthEntryToStore(deps, configPath, restoredHealth),
          async: (health) => health.updateAfterFileCommit(restoredHealth, healthSnapshot),
        };
      }
      return { restored: restoredFromBackup, error: restoreError };
    },
  };
}

export async function recoverConfigFromLastKnownGoodCore(params: {
  deps: ObserveRecoveryDeps;
  snapshot: ConfigFileSnapshot;
  reason: string;
  prepareCandidate:
    | PrepareConfigRecoveryCandidate
    | NonNullable<ConfigReadRecoveryParams["prepareBackupAsync"]>;
}): Promise<boolean> {
  const { deps, snapshot } = params;
  if (resolveIsConfigReadOnly(deps.env)) {
    return false;
  }
  if (!snapshot.exists || typeof snapshot.raw !== "string") {
    return false;
  }
  if (!shouldAttemptLastKnownGoodRecovery(snapshot)) {
    if (isPluginLocalInvalidConfigSnapshot(snapshot)) {
      deps.logger.warn(
        `Config last-known-good recovery skipped: invalidity is scoped to stale plugin config (${params.reason})`,
      );
    }
    return false;
  }
  const health = captureConfigHealthStateStore(deps, snapshot.path);
  const appendAudit = captureConfigAuditAppender(deps);
  const healthSnapshot = await health.read();
  const entry = readConfigHealthEntry(healthSnapshot.state, snapshot.path);
  const promoted = entry.lastPromotedGood;
  if (!promoted?.hash) {
    return false;
  }
  const lastGoodPath = `${snapshot.path}.last-good`;
  const backupRaw = await deps.fs.promises.readFile(lastGoodPath, "utf-8").catch(() => null);
  if (!backupRaw || hashConfigRaw(backupRaw) !== promoted.hash) {
    return false;
  }
  const backupStat = await deps.fs.promises.stat(lastGoodPath).catch(() => null);
  const backupParse = parseBackupConfigRaw(backupRaw);
  if (!backupParse) {
    return false;
  }
  const originalCandidate = { raw: backupRaw, parsed: backupParse.parsed };
  const prepared = await params.prepareCandidate(originalCandidate);
  if (!prepared.ok) {
    deps.logger.warn(
      `Config last-known-good recovery skipped: ${prepared.reason} (${params.reason})`,
    );
    return false;
  }
  const recoveryCandidate = prepared.candidate;
  const polluted = collectPollutedSecretPlaceholders(recoveryCandidate.parsed);
  if (polluted.length > 0) {
    deps.logger.warn(
      `Config last-known-good recovery skipped: redacted secret placeholder at ${polluted[0]}`,
    );
    return false;
  }
  const now = new Date().toISOString();
  const stat = await deps.fs.promises.stat(snapshot.path).catch(() => null);
  const current = createConfigHealthFingerprint({
    raw: snapshot.raw,
    parsed: snapshot.parsed,
    resolved: snapshot.resolved,
    stat,
    observedAt: now,
  });
  const assertUnchanged = createConfigRecoverySourceGuard(deps, [
    [snapshot.path, snapshot.raw, stat],
    [lastGoodPath, backupRaw, backupStat],
  ]);
  assertUnchanged();
  health.assertCurrent();
  const clobberedPath = await persistBoundedClobberedConfigSnapshot({
    deps,
    configPath: snapshot.path,
    raw: snapshot.raw,
    observedAt: now,
  });
  health.assertCurrent();
  if (clobberedPath === null) {
    deps.logger.warn(
      `Config last-known-good recovery deferred: ${snapshot.path}; original config snapshot could not be saved. Retry recovery.`,
    );
    return false;
  }
  if (recoveryCandidate.raw !== backupRaw) {
    warnIfJSON5CommentsWillBeStripped({
      raw: backupRaw,
      filePath: snapshot.path,
      warn: (message) => deps.logger.warn(message),
    });
  }
  await createRecoveryCommitEffect({
    deps,
    configPath: snapshot.path,
    raw: recoveryCandidate.raw,
    beforeCommit: assertUnchanged,
  }).async(health, appendAudit);
  await chmodConfigBestEffort({
    deps,
    configPath: snapshot.path,
    context: "last-known-good recovery",
  });
  const issueSummary = formatConfigIssueSummary([...snapshot.issues, ...snapshot.legacyIssues]);
  deps.logger.warn(
    `Config auto-restored from last-known-good: ${snapshot.path} (${params.reason})${issueSummary ? `; Rejected validation details: ${issueSummary}.` : ""} Original config kept at ${clobberedPath}; to undo, stop the Gateway and copy it back to ${snapshot.path} after correcting the reported problem.`,
  );
  await appendAudit(
    createConfigObserveAuditRecord({
      configPath: snapshot.path,
      valid: snapshot.valid,
      current,
      suspicious: [params.reason],
      lastKnownGood: promoted,
      backup: promoted,
      clobberedPath,
      restoredFromBackup: true,
      restoredBackupPath: lastGoodPath,
    }),
  );
  await health.updateAfterFileCommit(
    {
      lastKnownGood: promoted,
      lastPromotedGood: promoted,
      lastObservedSuspiciousSignature: null,
    },
    healthSnapshot,
  );
  return true;
}
