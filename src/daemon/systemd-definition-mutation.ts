import { randomUUID } from "node:crypto";
import { constants, promises as fs, type BigIntStats } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readFileHandleBounded } from "@openclaw/fs-safe/advanced";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import { resolveStateDir } from "../config/paths.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import { hasErrnoCode, isMissingPathError } from "../infra/errno.js";
import { withFileLock } from "../infra/file-lock.js";
import { canonicalPathFromExistingAncestor, findExistingAncestor } from "../infra/fs-safe.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { resolveLegacyGatewayProfileUnit } from "./constants.js";
import { withServiceInspectionBudget } from "./service-inspection-budget.js";
import { ServiceOwnershipRefusalError } from "./service-inspection-error.js";
import {
  readServiceFileState,
  type GatewayServiceDefinitionTransactionHooks,
} from "./service-stage.js";
import {
  assertServiceDefinitionWritable,
  type GatewayServiceEnv,
  type GatewayServiceReadOptions,
  type ServiceDefinitionMutationArtifact,
  type ServiceDefinitionMutationCapability,
  type SystemdServiceReadBinding,
  type SystemdServiceReadTarget,
} from "./service-types.js";
import {
  assertGatewayServiceUpdateCurrent,
  GatewayServiceAuthorityError,
  withGatewayServiceInstallationRecovery,
} from "./service-update-authority.js";
import { execSystemctlUser, readSystemctlDetail } from "./systemd-exec.js";
import {
  assertNoSystemGatewayOwnership,
  assertSystemdGatewayUnitUnowned,
  systemdGatewayOwnershipUnits,
  systemdLifecycleOperation,
} from "./systemd-scope.js";
import {
  isNodeSystemdEnvironment,
  readSystemdServiceExecStart,
  resolveSystemdEnvironmentFilePath,
  resolveSystemdServiceName,
  resolveSystemdUnitPath,
} from "./systemd-service-files.js";
import { isSystemSystemdOwnershipError } from "./systemd-system.js";
import { splitSystemdLogicalLines } from "./systemd-unit.js";

type Snapshot = { contents: Buffer; mode: number; requiresRegeneration?: boolean } | null;
type SystemdDefinitionMutation = {
  snapshots: Map<string, Snapshot>;
  publish: (file: string, contents: string | Buffer, mode: number) => Promise<void>;
  restore: (file: string, snapshot: Snapshot) => Promise<boolean>;
  assertRestoreAllowed: () => Promise<void>;
  restoreAll: () => Promise<boolean>;
  remove: (file: string) => Promise<void>;
};
const identity = (stat: BigIntStats, contents?: Buffer) =>
  [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, contents && sha256Hex(contents)].join(":");

function resolveMutationTargets(
  env: GatewayServiceEnv,
  environment: GatewayServiceEnv,
  target?: SystemdServiceReadTarget,
) {
  const unit = target?.unitPath ?? resolveSystemdUnitPath(env);
  const generated = resolveSystemdEnvironmentFilePath({
    stateDir: resolveStateDir({ ...env, ...environment }),
    environment,
  });
  return { unit, generated };
}

async function readStableFile(
  file: string,
  stat: BigIntStats,
  requireReplacement: boolean,
): Promise<{ contents: Buffer } | { sealed: true }> {
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || identity(opened) !== identity(stat)) {
      throw new Error("changed artifact");
    }
    if (requireReplacement && process.platform === "linux") {
      const fdinfo = await fs.readFile(`/proc/self/fdinfo/${handle.fd}`, "utf8");
      const mountId = /^mnt_id:\s+(\d+)$/m.exec(fdinfo)?.[1];
      const mount = (await fs.readFile("/proc/self/mountinfo", "utf8"))
        .split("\n")
        .find((line) => mountId && line.startsWith(`${mountId} `))
        ?.split(" ");
      if (!mount?.[4] || !mount[5]) {
        throw new Error("Cannot inspect the service artifact mount.");
      }
      if (
        mount[5].split(",").includes("ro") ||
        decodeMountInfoPath(mount[4]) === (await fs.realpath(file))
      ) {
        return { sealed: true };
      }
    }
    return { contents: await readFileHandleBounded(handle, Infinity) };
  } finally {
    await handle.close();
  }
}

async function readWaitingUnitDropIns(unit: string): Promise<string[]> {
  const directory = `${unit}.d`;
  const names = await fs.readdir(directory).catch((error: unknown) => {
    if (isMissingPathError(error)) {
      return [];
    }
    throw error;
  });
  return names
    .filter((name) => name.endsWith(".conf") && !name.startsWith("."))
    .toSorted()
    .map((name) => path.join(directory, name));
}

async function inspect(
  env: GatewayServiceEnv,
  environment: GatewayServiceEnv,
  options?: GatewayServiceReadOptions,
) {
  const { unit, generated } = resolveMutationTargets(env, environment, options?.systemdReadTarget);
  const snapshots = new Map<string, Snapshot>();
  const fingerprint = new Map<string, string>();
  let shared = new Set<string>();
  let sourcePath: string | undefined;
  let artifactPath: string | undefined;
  let repairStateDirectory = false;
  const result = (capability: ServiceDefinitionMutationCapability) => ({
    capability:
      capability.kind !== "writable" && artifactPath
        ? { ...capability, path: artifactPath }
        : capability,
    snapshots,
    fingerprint,
    shared,
    sourcePath,
    repairStateDirectory,
  });
  let artifact: ServiceDefinitionMutationArtifact | undefined;
  try {
    const command = await readSystemdServiceExecStart(env, {
      ...options,
      requireEffective: true,
    });
    sourcePath = command?.sourcePath;
    const targets = new Set([unit, generated, `${unit}.bak`]);
    const definitions = new Set(
      command ? (command.definitionPaths ?? []) : await readWaitingUnitDropIns(unit),
    );
    shared = new Set(
      [...definitions].filter(
        (file) =>
          file !== command?.sourcePath &&
          !targets.has(file) &&
          path.basename(path.dirname(file)) === "service.d",
      ),
    );
    const definitionParents = new Set(
      [...definitions].filter((file) => !shared.has(file)).map(path.dirname),
    );
    const parents = new Set([path.dirname(unit), path.dirname(generated), ...definitionParents]);
    const artifacts = new Set([...parents, ...targets, ...definitions]);
    for (const file of artifacts) {
      const directory = parents.has(file) && !definitions.has(file);
      const required = definitions.has(file) || definitionParents.has(file);
      artifact = !directory
        ? "service-file"
        : file === path.dirname(unit)
          ? "service-directory"
          : file === path.dirname(generated)
            ? "state-directory"
            : "definition-directory";
      const inspected =
        directory && !required ? ((await findExistingAncestor(file)) ?? file) : file;
      artifactPath = inspected;
      const stat = await fs.lstat(inspected, { bigint: true }).catch((error: unknown) => {
        if (required || !hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
      });
      if (!stat) {
        fingerprint.set(file, "missing");
        continue;
      }
      const dropIn = definitions.has(file) && !targets.has(file) && file !== command?.sourcePath;
      const linkedDropIn = dropIn && stat.isSymbolicLink();
      if (!directory && !linkedDropIn && stat.isSymbolicLink()) {
        return result({ kind: "unknown", reason: "symlink", artifact });
      }
      const actual = stat.isSymbolicLink() ? await fs.stat(inspected, { bigint: true }) : stat;
      if (
        (!shared.has(file) || linkedDropIn) &&
        !(linkedDropIn && actual.uid === 0n) &&
        actual.uid !== BigInt(process.geteuid?.() ?? -1)
      ) {
        return result({ kind: "sealed", reason: "foreign-owner", artifact });
      }
      if (directory && !actual.isDirectory()) {
        return result({ kind: "unknown", reason: "invalid-artifact", artifact });
      }
      const repairableGeneratedFile = actual.isFile() && (file === unit || file === `${unit}.bak`);
      const repairableStateDirectory =
        directory &&
        file === path.dirname(generated) &&
        inspected === file &&
        !stat.isSymbolicLink();
      const requiresRegeneration = Boolean(actual.mode & 0o022n);
      if (requiresRegeneration && !repairableGeneratedFile && !repairableStateDirectory) {
        return result({ kind: "unknown", reason: "unsafe-permissions", artifact });
      }
      repairStateDirectory ||= requiresRegeneration && repairableStateDirectory;
      if (directory) {
        await fs.access(inspected, constants.W_OK | constants.X_OK);
        fingerprint.set(file, `${inspected}:${identity(stat)}:${identity(actual)}`);
        continue;
      }
      const snapshot = await readStableFile(
        linkedDropIn ? await fs.realpath(file) : file,
        actual,
        !shared.has(file) && !linkedDropIn,
      );
      if ("sealed" in snapshot) {
        return result({ kind: "sealed", reason: "sealed-mount", artifact });
      }
      const { contents } = snapshot;
      fingerprint.set(file, identity(actual, contents));
      if (targets.has(file)) {
        snapshots.set(file, {
          contents,
          mode: Number(stat.mode & 0o777n),
          ...(requiresRegeneration ? { requiresRegeneration: true } : {}),
        });
      }
    }
    return result({ kind: "writable" });
  } catch (error) {
    if (error instanceof GatewayServiceAuthorityError || hasCommandProcessCleanupError(error)) {
      throw error;
    }
    return result({ kind: "unknown", reason: "inspection-failed", artifact });
  }
}

export async function readSystemdDefinitionMutationCapability(
  env: GatewayServiceEnv,
  options?: {
    environment?: GatewayServiceEnv;
    operation?: "write" | "lifecycle";
    timeoutMs?: number;
    requireLoaded?: boolean;
    systemdReadBinding?: SystemdServiceReadBinding;
    systemdReadTarget?: SystemdServiceReadTarget;
  },
): Promise<ServiceDefinitionMutationCapability> {
  return await withServiceInspectionBudget<Promise<ServiceDefinitionMutationCapability>>(
    async (inspectionBudget) => {
      if (options?.systemdReadTarget?.scope === "system") {
        return { kind: "sealed", reason: "system-owned" };
      }
      const selected =
        options?.systemdReadTarget?.unitName ?? path.basename(resolveSystemdUnitPath(env));
      const { environment = env, operation, ...readOptions } = options ?? {};
      const names =
        selected === "openclaw-gateway.service"
          ? [selected, "openclaw.service"]
          : systemdGatewayOwnershipUnits(env, selected, operation);
      const budget =
        options?.timeoutMs && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
          ? options.timeoutMs
          : options?.requireLoaded
            ? 5000
            : undefined;
      const deadlineAt = budget === undefined ? undefined : inspectionBudget.now() + budget;
      const remaining = () => {
        if (deadlineAt === undefined) {
          return undefined;
        }
        const value = deadlineAt - inspectionBudget.now();
        if (value <= 0) {
          throw new Error("Definition inspection deadline expired.");
        }
        return value;
      };
      const unverified = { kind: "unknown", reason: "system-ownership-unverified" } as const;
      let unverifiedOwnership = false;
      for (const name of names) {
        try {
          await assertSystemdGatewayUnitUnowned(
            env,
            selected,
            name,
            remaining(),
            options?.requireLoaded ? { requireLoaded: true } : undefined,
          );
        } catch (error) {
          if (hasCommandProcessCleanupError(error)) {
            throw error;
          }
          const owned = isSystemSystemdOwnershipError(error)
            ? error.ownership.status !== "unverifiable"
            : error instanceof ServiceOwnershipRefusalError &&
              error.reason === "systemd-competing-managers";
          if (owned) {
            return { kind: "sealed", reason: "system-owned" };
          }
          if (!options?.requireLoaded || !isSystemSystemdOwnershipError(error)) {
            return unverified;
          }
          unverifiedOwnership = true;
        }
      }
      try {
        const { capability } = await inspect(env, environment, {
          ...readOptions,
          timeoutMs: remaining(),
        });
        return unverifiedOwnership && capability.kind !== "writable" ? unverified : capability;
      } catch (error) {
        if (hasCommandProcessCleanupError(error)) {
          throw error;
        }
        return unverifiedOwnership ? unverified : { kind: "unknown", reason: "inspection-failed" };
      }
    },
  );
}

export async function assertSystemdInstallAllowed(
  env: GatewayServiceEnv,
  stagedUnit?: string,
  operation = systemdLifecycleOperation(),
  timeoutMs?: number,
) {
  const legacy = resolveLegacyGatewayProfileUnit(env.OPENCLAW_PROFILE);
  if (legacy && legacy !== stagedUnit && `${resolveSystemdServiceName(env)}.service` === legacy) {
    await assertNoSystemGatewayOwnership({ ...env, OPENCLAW_SYSTEMD_UNIT: undefined }, timeoutMs);
  }
  await assertNoSystemGatewayOwnership(env, timeoutMs, stagedUnit ? "write" : operation);
}

export async function withSystemdDefinitionMutation<T>(
  env: GatewayServiceEnv,
  environment: GatewayServiceEnv,
  run: (mutation: SystemdDefinitionMutation) => Promise<T>,
  options?: {
    timeoutMs?: number;
    definitionTransaction?: GatewayServiceDefinitionTransactionHooks;
    warn?: (message: string) => void;
  },
): Promise<T> {
  const deadlineAt =
    options?.timeoutMs && options.timeoutMs > 0 ? performance.now() + options.timeoutMs : undefined;
  const remainingTimeoutMs = () =>
    deadlineAt === undefined ? undefined : Math.max(1, deadlineAt - performance.now());
  const recoveryOperation = systemdLifecycleOperation();
  const { unit, generated } = resolveMutationTargets(env, environment);
  const canonicalTargets = () =>
    Promise.all([unit, generated].map(canonicalPathFromExistingAncestor));
  const preparation = await withGatewayServiceInstallationRecovery(
    async () => {
      const initial = await inspect(env, environment, { timeoutMs: remainingTimeoutMs() });
      assertServiceDefinitionWritable(initial.capability);
      assertGatewayServiceUpdateCurrent();
      await fs.mkdir(path.dirname(unit), { recursive: true, mode: 0o755 });
      assertGatewayServiceUpdateCurrent();
      await fs.mkdir(path.dirname(generated), { recursive: true, mode: 0o700 });
      if (initial.repairStateDirectory) {
        const directory = await fs.open(
          path.dirname(generated),
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        try {
          const stat = await directory.stat();
          if (stat.uid !== process.geteuid?.()) {
            throw new Error("Cannot repair a foreign-owned service state directory.");
          }
          assertGatewayServiceUpdateCurrent();
          await directory.chmod(0o700);
        } finally {
          await directory.close();
        }
      }
      return { initial, lockedTargets: await canonicalTargets() };
    },
    async () => false,
  );
  let initial = preparation.initial;
  const { lockedTargets } = preparation;
  const targets = lockedTargets
    .map((target) => path.join(path.dirname(target), `.openclaw-${sha256Hex(target)}`))
    .toSorted();
  const execute = async (): Promise<T> => {
    const refresh = async (unchanged = false, firstUnitPublication = false) => {
      const current = await inspect(env, environment, { timeoutMs: remainingTimeoutMs() });
      assertServiceDefinitionWritable(current.capability);
      const expected = new Map(initial.fingerprint);
      if (firstUnitPublication && !initial.sourcePath && current.sourcePath === unit) {
        for (const [file, fingerprint] of current.fingerprint) {
          if (current.shared.has(file) && !expected.has(file)) {
            expected.set(file, fingerprint);
          }
        }
      }
      if (unchanged) {
        const changed = [...new Set([...expected.keys(), ...current.fingerprint.keys()])]
          .filter((file) => current.fingerprint.get(file) !== expected.get(file))
          .toSorted();
        if (changed.length > 0) {
          throw new Error(
            `Service files changed during installation: ${changed.join(", ")}. Wait for other service-file changes to finish, then retry installation.`,
          );
        }
      }
      initial = current;
    };
    await withGatewayServiceInstallationRecovery(
      async () => {
        await refresh();
        if (!isDeepStrictEqual(await canonicalTargets(), lockedTargets)) {
          throw new Error("Managed service lock targets changed during acquisition.");
        }
      },
      async () => false,
    );
    const allowed = new Set([unit, generated, `${unit}.bak`]);
    const snapshots = initial.snapshots;
    const publications = new Map<string, string>();
    let reloadPending = false;
    const assertRestoreAllowed = () =>
      options?.definitionTransaction
        ? assertNoSystemGatewayOwnership(env, remainingTimeoutMs())
        : assertSystemdInstallAllowed(env, undefined, recoveryOperation, remainingTimeoutMs());
    const reloadRestoredDefinition = async () => {
      if (!reloadPending) {
        return;
      }
      try {
        await assertRestoreAllowed();
        const result = await execSystemctlUser(
          env,
          ["daemon-reload"],
          remainingTimeoutMs(),
          assertGatewayServiceUpdateCurrent,
        );
        assertGatewayServiceUpdateCurrent();
        if (result.code !== 0 || result.termination !== "exit") {
          throw new Error(
            `systemctl rollback daemon-reload failed: ${readSystemctlDetail(result)}`,
          );
        }
        reloadPending = false;
      } catch (error) {
        const message = `Systemd rollback reload was not confirmed; service inputs including ${generated} were retained. Retry service installation from the same profile after the user manager is available.`;
        options?.warn?.(message);
        throw new Error(message, { cause: error });
      }
    };
    const publish = async (
      file: string,
      contents: string | Buffer,
      mode: number,
      rollback = true,
    ) => {
      if (!allowed.has(file)) {
        throw new Error("Not a managed service publication target.");
      }
      await options?.definitionTransaction?.beforeWrite();
      await refresh(true);
      const previous = initial.snapshots.get(file) ?? null;
      await readServiceFileState(file);
      await refresh(true);
      const directory = await fs.realpath(path.dirname(file));
      const temporary = path.join(directory, `${path.basename(file)}.${randomUUID()}.tmp`);
      try {
        assertGatewayServiceUpdateCurrent();
        await fs.writeFile(temporary, contents, { flag: "wx", mode: mode | 0o200 });
        const temporaryHandle = await fs.open(temporary, constants.O_WRONLY | constants.O_NOFOLLOW);
        try {
          await temporaryHandle.chmod(mode);
        } finally {
          await temporaryHandle.close();
        }
        const written = await fs.lstat(temporary, { bigint: true });
        if (file === unit || file === generated) {
          await options?.definitionTransaction?.filePrepared(file, temporary);
        }
        await refresh(true);
        assertGatewayServiceUpdateCurrent();
        options?.definitionTransaction?.assertCurrent();
        await fs.rename(temporary, file);
        reloadPending ||= file === unit;
        const published = identity(written, Buffer.from(contents));
        initial.fingerprint.set(file, published);
        publications.set(file, published);
        const recordPublication = async () => {
          await refresh(true, file === unit && previous === null);
          const after = await readServiceFileState(file);
          if (
            !after ||
            after.dev !== written.dev.toString() ||
            after.ino !== written.ino.toString() ||
            after.sha256 !== sha256Hex(Buffer.from(contents)) ||
            after.mode !== mode
          ) {
            throw new Error("Managed service artifact changed after publication.");
          }
          await refresh(true);
          if (file === unit || file === generated) {
            await options?.definitionTransaction?.fileWritten(file, contents);
          }
        };
        if (options?.definitionTransaction) {
          await recordPublication();
        } else {
          await withGatewayServiceInstallationRecovery(recordPublication, async () =>
            rollback ? restore(file, previous) : false,
          );
        }
      } finally {
        await fs.unlink(temporary).catch(() => undefined);
      }
    };
    const remove = async (file: string) => {
      if (file !== generated) {
        throw new Error("Only a generated environment file can be retired during restoration.");
      }
      await options?.definitionTransaction?.beforeWrite();
      await refresh(true);
      await options?.definitionTransaction?.filePrepared(file, null);
      assertGatewayServiceUpdateCurrent();
      options?.definitionTransaction?.assertCurrent();
      await fs.unlink(file);
      initial.fingerprint.set(file, "missing");
      await options?.definitionTransaction?.fileWritten(file, null);
      await refresh(true);
    };
    const restore = async (file: string, snapshot: Snapshot) => {
      if (!allowed.has(file) && snapshot) {
        throw new Error("Not a managed service publication target.");
      }
      const published = publications.get(file);
      if (published === undefined) {
        return false;
      }
      const current = await inspect(env, environment, { timeoutMs: remainingTimeoutMs() });
      if (current.capability.kind !== "writable" || current.fingerprint.get(file) !== published) {
        return false;
      }
      const currentUnit = current.snapshots.get(unit);
      const originalUnit = snapshots.get(unit);
      if (
        file === generated &&
        snapshot === null &&
        currentUnit &&
        (!originalUnit || !currentUnit.contents.equals(originalUnit.contents)) &&
        splitSystemdLogicalLines(currentUnit.contents.toString("utf8")).some((line) =>
          /^\s*EnvironmentFile\s*=\s*\S/u.test(line),
        )
      ) {
        throw new Error(
          `Managed service unit changed during publication and may still reference ${file}; retained for inspection.`,
        );
      }
      initial = current;
      if (snapshot) {
        await publish(file, snapshot.contents, snapshot.mode, false);
      } else if (file === generated) {
        await reloadRestoredDefinition();
        await remove(file);
      } else {
        await refresh(true);
        assertGatewayServiceUpdateCurrent();
        await fs.unlink(file);
        initial.fingerprint.set(file, "missing");
        await refresh(true);
      }
      publications.delete(file);
      return true;
    };
    return await run({
      snapshots,
      publish,
      restore,
      assertRestoreAllowed,
      restoreAll: async () => {
        let restored = false;
        let failure: Error | undefined;
        const files = [unit, `${unit}.bak`, ...(isNodeSystemdEnvironment(env) ? [] : [generated])];
        const order = files.toSorted(
          (a, b) =>
            (a === unit ? 1 : snapshots.has(a) ? 0 : 2) -
            (b === unit ? 1 : snapshots.has(b) ? 0 : 2),
        );
        for (const file of order) {
          try {
            restored = (await restore(file, snapshots.get(file) ?? null)) || restored;
            if (file === unit) {
              await reloadRestoredDefinition();
            }
          } catch (error) {
            if (file === unit || (file === generated && snapshots.has(generated))) {
              throw error;
            }
            failure ??= toErrorObject(error, "Systemd rollback failed.");
          }
        }
        if (failure) {
          throw failure;
        }
        if (files.some((file) => publications.has(file))) {
          throw new Error(
            "Managed service artifacts changed during publication; recovery remains pending.",
          );
        }
        return restored;
      },
      remove,
    });
  };
  const lockOptions = () => {
    const timeoutMs = remainingTimeoutMs();
    return {
      stale: 60_000,
      retries: {
        retries: timeoutMs === undefined ? 100 : Math.max(0, Math.ceil(timeoutMs / 50) - 1),
        factor: 1,
        minTimeout: 50,
        maxTimeout: 100,
      },
    };
  };
  const acquire = async (index: number): Promise<T> =>
    index === targets.length
      ? execute()
      : withFileLock(targets[index]!, lockOptions(), () => acquire(index + 1));
  return await acquire(0);
}
