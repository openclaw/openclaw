import type fs from "node:fs";
import { formatErrorMessage } from "../infra/errors.js";
import { isStateDatabaseReadAdmissionInvalidatedError } from "../state/openclaw-state-db-async-lifecycle.js";
import {
  enqueueConfigAuditRecord,
  captureConfigAuditAppender,
  createConfigObserveAuditRecord,
} from "./io.audit.js";
import {
  captureConfigHealthStateStore,
  readConfigHealthStateFromStore,
  patchConfigHealthEntryToStore,
} from "./io.health-state.js";
import type {
  ConfigHealthEntry,
  ConfigHealthFingerprint,
  ConfigHealthSnapshot,
  ConfigHealthState,
  ConfigHealthUpdateResult,
} from "./io.health-state.types.js";
import {
  createConfigHealthFingerprint,
  readConfigFingerprintForPath,
  readConfigFingerprintForPathSync,
  readConfigHealthEntry,
} from "./io.observe-state.js";
import {
  createInheritedConfigAnomalySignature,
  resolveConfigObserveSuspiciousReasons,
} from "./io.observe-suspicious.js";
import type { NormalizedConfigIoDeps } from "./io.read.types.js";
import type { ConfigFileSnapshot } from "./types.js";

function sameFingerprint(
  left: ConfigHealthFingerprint | undefined,
  right: ConfigHealthFingerprint,
): boolean {
  if (!left) {
    return false;
  }
  return (
    left.hash === right.hash &&
    left.bytes === right.bytes &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.hasMeta === right.hasMeta &&
    left.gatewayMode === right.gatewayMode
  );
}

function createObservedFingerprint(snapshot: ConfigFileSnapshot, stat: fs.Stats | null) {
  const raw = snapshot.raw as string;
  return createConfigHealthFingerprint({
    raw,
    parsed: snapshot.parsed,
    resolved: snapshot.resolved,
    stat,
  });
}

function resolveObservation(params: {
  snapshot: ConfigFileSnapshot;
  current: ConfigHealthFingerprint;
  healthState: ConfigHealthState;
  backupBaseline?: ConfigHealthFingerprint;
}) {
  const entry = readConfigHealthEntry(params.healthState, params.snapshot.path);
  const baseline = entry.lastKnownGood ?? params.backupBaseline;
  const suspicious = resolveConfigObserveSuspiciousReasons({
    hash: params.current.hash,
    lastObservedSuspiciousSignature: entry.lastObservedSuspiciousSignature,
    bytes: params.current.bytes,
    gatewayMode: params.current.gatewayMode,
    parsed: params.snapshot.parsed,
    lastKnownGood: baseline,
  });
  return { entry, baseline, suspicious };
}

function resolveHealthyObservationChanges(params: {
  snapshot: ConfigFileSnapshot;
  current: ConfigHealthFingerprint;
  entry: ConfigHealthEntry;
}): Pick<ConfigHealthEntry, "lastKnownGood" | "lastObservedSuspiciousSignature"> | null {
  if (!params.snapshot.valid) {
    return null;
  }
  const changes = { lastKnownGood: params.current, lastObservedSuspiciousSignature: null };
  return !sameFingerprint(params.entry.lastKnownGood, params.current) ||
    params.entry.lastObservedSuspiciousSignature !== null
    ? changes
    : null;
}

export async function readConfigComparisonCopy(deps: NormalizedConfigIoDeps, configPath: string) {
  const path = `${configPath}.last-good`;
  const lastGood = await readConfigFingerprintForPath(deps, path);
  return lastGood
    ? { path, fingerprint: lastGood }
    : {
        path: `${configPath}.bak`,
        fingerprint: await readConfigFingerprintForPath(deps, `${configPath}.bak`),
      };
}

export async function observeConfigSnapshot(
  deps: NormalizedConfigIoDeps,
  snapshot: ConfigFileSnapshot,
  assertCurrent?: () => void,
): Promise<void> {
  if (!snapshot.exists || typeof snapshot.raw !== "string") {
    return;
  }
  assertCurrent?.();
  try {
    const health = captureConfigHealthStateStore(deps, snapshot.path, assertCurrent);
    const appendAudit = captureConfigAuditAppender(deps, health.assertCurrent);
    const stat = await deps.fs.promises.stat(snapshot.path).catch(() => null);
    health.assertCurrent();
    const current = createObservedFingerprint(snapshot, stat);
    const healthSnapshot = await health.read();
    const healthState = healthSnapshot.state;
    const backupPath = `${snapshot.path}.bak`;
    const initialEntry = readConfigHealthEntry(healthState, snapshot.path);
    const backupBaseline =
      initialEntry.lastKnownGood ??
      (await readConfigComparisonCopy(deps, snapshot.path)).fingerprint ??
      undefined;
    health.assertCurrent();
    const { entry, baseline, suspicious } = resolveObservation({
      snapshot,
      current,
      healthState,
      backupBaseline,
    });
    if (suspicious.length === 0) {
      const changes = resolveHealthyObservationChanges({ snapshot, current, entry });
      if (changes) {
        await health.update(changes, healthSnapshot);
      }
      return;
    }
    const signature = `${current.hash}:${suspicious.join(",")}`;
    if (entry.lastObservedSuspiciousSignature === signature) {
      return;
    }
    const backup =
      (baseline?.hash ? baseline : null) ?? (await readConfigFingerprintForPath(deps, backupPath));
    health.assertCurrent();
    deps.logger.warn(`Config observe anomaly: ${snapshot.path} (${suspicious.join(", ")})`);
    await appendAudit(
      createConfigObserveAuditRecord({
        configPath: snapshot.path,
        valid: snapshot.valid,
        current,
        suspicious,
        lastKnownGood: entry.lastKnownGood,
        backup,
      }),
    );
    await health.update({ lastObservedSuspiciousSignature: signature }, healthSnapshot);
  } catch (error) {
    if (isStateDatabaseReadAdmissionInvalidatedError(error)) {
      return;
    }
    throw error;
  }
}

export type ConfigHealthBaselineCompensation = {
  configPath: string;
  candidate: ConfigHealthFingerprint;
  previousLastKnownGood: ConfigHealthFingerprint;
  previousSuspiciousSignature: string | null;
};

export type ConfigHealthBaselineCapture = {
  configPath: string;
  previousLastKnownGood: ConfigHealthFingerprint;
  previousSuspiciousSignature: string | null;
};

const CONFIG_HEALTH_TRANSITION_ATTEMPTS = 4;

async function settleConfigHealthTransition(
  deps: NormalizedConfigIoDeps,
  configPath: string,
  transition: (
    store: ReturnType<typeof captureConfigHealthStateStore>,
    snapshot: ConfigHealthSnapshot,
  ) => Promise<ConfigHealthUpdateResult>,
): Promise<boolean> {
  for (let attempt = 0; attempt < CONFIG_HEALTH_TRANSITION_ATTEMPTS; attempt += 1) {
    const store = captureConfigHealthStateStore(deps, configPath);
    const healthSnapshot = await store.read();
    if (healthSnapshot.basis === null) {
      return false;
    }
    const result = await transition(store, healthSnapshot);
    if (result.status !== "conflict") {
      return result.status === "applied";
    }
  }
  return false;
}

export async function captureConfigHealthBaselineForWrite(
  deps: NormalizedConfigIoDeps,
  configPath: string,
): Promise<ConfigHealthBaselineCapture | null> {
  try {
    const store = captureConfigHealthStateStore(deps, configPath);
    const snapshot = await store.read();
    const entry = readConfigHealthEntry(snapshot.state, configPath);
    const previousLastKnownGood =
      entry.lastKnownGood ?? (await readConfigFingerprintForPath(deps, `${configPath}.last-good`));
    return previousLastKnownGood
      ? {
          configPath,
          previousLastKnownGood,
          previousSuspiciousSignature: entry.lastObservedSuspiciousSignature ?? null,
        }
      : null;
  } catch (error) {
    deps.logger.warn(
      `Config last-known-good baseline capture failed: ${formatErrorMessage(error)}`,
    );
    return null;
  }
}

export async function advanceConfigHealthBaselineForAcceptedWrite(
  deps: NormalizedConfigIoDeps,
  capture: ConfigHealthBaselineCapture | null,
  params: {
    sourceSnapshot: ConfigFileSnapshot;
    raw: string;
    parsed: unknown;
    resolved?: unknown;
  },
): Promise<ConfigHealthBaselineCompensation | null> {
  if (!capture) {
    return null;
  }
  const baseline = capture;
  let compensation: ConfigHealthBaselineCompensation | null = null;
  try {
    const stat = await deps.fs.promises.stat(baseline.configPath).catch(() => null);
    const current = createConfigHealthFingerprint({
      raw: params.raw,
      parsed: params.parsed,
      resolved: params.resolved,
      stat,
    });
    const suspicious = resolveConfigObserveSuspiciousReasons({
      bytes: current.bytes,
      gatewayMode: current.gatewayMode,
      parsed: params.parsed,
      lastKnownGood: baseline.previousLastKnownGood,
    });
    if (suspicious.some((reason) => !reason.startsWith("size-drop-vs-last-good:"))) {
      return null;
    }
    compensation = {
      configPath: baseline.configPath,
      candidate: current,
      previousLastKnownGood: baseline.previousLastKnownGood,
      previousSuspiciousSignature: baseline.previousSuspiciousSignature,
    };
    const source = params.sourceSnapshot;
    const before =
      typeof source.raw === "string"
        ? createConfigHealthFingerprint({
            raw: source.raw,
            parsed: source.parsed,
            resolved: source.resolved,
            stat: null,
          })
        : null;
    const preserveBaseline = before
      ? resolveConfigObserveSuspiciousReasons({
          ...before,
          parsed: source.parsed,
          lastKnownGood: baseline.previousLastKnownGood,
          lastObservedSuspiciousSignature: baseline.previousSuspiciousSignature,
        }).length > 0
      : baseline.previousLastKnownGood.bytes > 0;
    const nextBaseline = preserveBaseline ? baseline.previousLastKnownGood : current;
    const nextSignature = preserveBaseline
      ? createInheritedConfigAnomalySignature(current.hash)
      : null;
    const settled = await settleConfigHealthTransition(
      deps,
      baseline.configPath,
      async (store, healthSnapshot) => {
        const entry = readConfigHealthEntry(healthSnapshot.state, baseline.configPath);
        const persisted = entry.lastKnownGood;
        if (
          persisted &&
          persisted.hash !== baseline.previousLastKnownGood.hash &&
          persisted.hash !== current.hash
        ) {
          return { status: "applied" };
        }
        if (
          persisted?.hash === nextBaseline.hash &&
          (entry.lastObservedSuspiciousSignature ?? null) === nextSignature
        ) {
          return { status: "applied" };
        }
        return store.updateAfterFileCommit(
          { lastKnownGood: nextBaseline, lastObservedSuspiciousSignature: nextSignature },
          healthSnapshot,
        );
      },
    );
    if (!settled) {
      deps.logger.warn(
        `Config last-known-good baseline advance did not settle: ${baseline.configPath}`,
      );
    }
    return compensation;
  } catch (error) {
    deps.logger.warn(
      `Config last-known-good baseline advance failed: ${formatErrorMessage(error)}`,
    );
    return compensation;
  }
}

export async function restoreConfigHealthBaselineForRolledBackWrite(
  deps: NormalizedConfigIoDeps,
  compensation: ConfigHealthBaselineCompensation | null,
): Promise<void> {
  if (!compensation) {
    return;
  }
  const record = compensation;
  try {
    const settled = await settleConfigHealthTransition(
      deps,
      record.configPath,
      async (store, healthSnapshot) => {
        const entry = readConfigHealthEntry(healthSnapshot.state, record.configPath);
        const inheritedMarker =
          entry.lastObservedSuspiciousSignature ===
          createInheritedConfigAnomalySignature(record.candidate.hash);
        if (
          entry.lastKnownGood?.hash !== record.candidate.hash &&
          !(entry.lastKnownGood?.hash === record.previousLastKnownGood.hash && inheritedMarker)
        ) {
          return { status: "applied" };
        }
        const restoreMarker = entry.lastObservedSuspiciousSignature == null || inheritedMarker;
        return store.updateAfterFileCommit(
          {
            lastKnownGood: record.previousLastKnownGood,
            ...(restoreMarker
              ? { lastObservedSuspiciousSignature: record.previousSuspiciousSignature }
              : {}),
          },
          healthSnapshot,
        );
      },
    );
    if (!settled) {
      deps.logger.warn(
        `Config last-known-good baseline restore did not settle: ${record.configPath}`,
      );
    }
  } catch (error) {
    deps.logger.warn(
      `Config last-known-good baseline restore failed: ${formatErrorMessage(error)}`,
    );
  }
}

export function observeConfigSnapshotSync(
  deps: NormalizedConfigIoDeps,
  snapshot: ConfigFileSnapshot,
): void {
  if (!snapshot.exists || typeof snapshot.raw !== "string") {
    return;
  }
  const stat = deps.fs.statSync(snapshot.path, { throwIfNoEntry: false }) ?? null;
  const current = createObservedFingerprint(snapshot, stat);
  const healthState = readConfigHealthStateFromStore(deps);
  const backupPath = `${snapshot.path}.bak`;
  const initialEntry = readConfigHealthEntry(healthState, snapshot.path);
  const backupBaseline =
    initialEntry.lastKnownGood ??
    readConfigFingerprintForPathSync(deps, `${snapshot.path}.last-good`) ??
    readConfigFingerprintForPathSync(deps, backupPath) ??
    undefined;
  const { entry, baseline, suspicious } = resolveObservation({
    snapshot,
    current,
    healthState,
    backupBaseline,
  });
  if (suspicious.length === 0) {
    const changes = resolveHealthyObservationChanges({ snapshot, current, entry });
    if (changes) {
      patchConfigHealthEntryToStore(deps, snapshot.path, changes);
    }
    return;
  }
  const signature = `${current.hash}:${suspicious.join(",")}`;
  if (entry.lastObservedSuspiciousSignature === signature) {
    return;
  }
  const backup =
    (baseline?.hash ? baseline : null) ?? readConfigFingerprintForPathSync(deps, backupPath);
  deps.logger.warn(`Config observe anomaly: ${snapshot.path} (${suspicious.join(", ")})`);
  enqueueConfigAuditRecord({
    env: deps.env,
    homedir: deps.homedir,
    record: createConfigObserveAuditRecord({
      configPath: snapshot.path,
      valid: snapshot.valid,
      current,
      suspicious,
      lastKnownGood: entry.lastKnownGood,
      backup,
    }),
  });
  patchConfigHealthEntryToStore(deps, snapshot.path, {
    lastObservedSuspiciousSignature: signature,
  });
}
