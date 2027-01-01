import { randomUUID } from "node:crypto";
import { on } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { acquireFileLock } from "@openclaw/fs-safe/file-lock";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveConfigPath } from "../config/paths.js";
import { syncDirectoryIfSupported } from "../infra/directory-durability.js";
import { visitDirectoryTreeStrict } from "../infra/directory-walk.js";
import { hasErrnoCode, ignoreMissingPath } from "../infra/errno.js";
import { resolveGitReleasePrefix, servingGitReleaseSlot } from "../infra/git-release-paths.js";
import { readJsonIfExists } from "../infra/json-files.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
import type { RenameWait } from "../infra/package-update-filesystem.js";
import { isPathInside } from "../infra/path-guards.js";
import { isLockOwnerDefinitelyStale } from "../infra/stale-lock-file.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";

export type Trial = {
  v: 2;
  runId: string;
  phase: "pending" | "trial" | "restoring" | "committed" | "rolled-back";
  target: string;
  previous: string;
  buildId?: string;
  version: string;
  createdAt: number;
  attempts: number;
  config?: string;
  acceptCapabilities?: boolean;
  restoring?: Array<{ suffix: string; files: string[] }>;
  outcome?: {
    status: "succeeded" | "rolled-back";
    buildId?: string;
    reason?: string;
    stderrTail?: string;
    downtimeMs?: number;
    at: number;
  };
  reported?: boolean;
};
export type Staging = { id: string; path: string; releaseRoot: string };
export type UpdateLock = {
  runId: string;
  pid: number;
  startedAt: number;
  deadlineMs: number;
  starttime?: number | null;
};

export const resolvePrefix = resolveGitReleasePrefix;

export async function hasReleaseUpdateOwner(env = process.env) {
  const prefix = resolvePrefix(env);
  const selected = readPackageReleaseSlotSync(servingGitReleaseSlot(prefix));
  return Boolean(selected) || (await readTrial(prefix))?.v === 2;
}

export async function allocateStaging(
  { id = randomUUID() }: { id?: string } = {},
  prefix = resolvePrefix(),
): Promise<Staging> {
  const staging = path.join(prefix, "releases", `.staging-${randomUUID()}`);
  await fs.mkdir(staging);
  return { id, path: staging, releaseRoot: path.join(staging, "openclaw") };
}

export async function publishStaging(staging: Staging, wait?: RenameWait): Promise<string> {
  const destination = path.join(path.dirname(staging.path), staging.id);
  const found: string[] = [];
  await visitDirectoryTreeStrict(
    staging.releaseRoot,
    ({ relativePath, dirent }) => {
      if (dirent.isSymbolicLink()) {
        found.push(path.join(staging.releaseRoot, relativePath));
      }
    },
    { maxEntries: Number.MAX_SAFE_INTEGER },
  );
  const links: Array<{ path: string; target: string; type: "junction" | "file" }> = [];
  for (const link of found) {
    const target = await fs.readlink(link);
    if (!path.isAbsolute(target) || !isPathInside(staging.path, target)) {
      continue;
    }
    const stat = await fs.stat(target).catch(() => undefined);
    if (stat) {
      links.push({ path: link, target, type: stat.isDirectory() ? "junction" : "file" });
    }
  }
  const { renameStagedNpmPackageRoot } = await import("../infra/package-update-filesystem.js");
  await renameStagedNpmPackageRoot(staging.path, destination, process.platform, wait);
  const moved = (file: string) => path.join(destination, path.relative(staging.path, file));
  for (const link of links) {
    await fs.unlink(moved(link.path));
    await fs.symlink(moved(link.target), moved(link.path), link.type);
  }
  await syncDirectoryIfSupported(path.dirname(destination));
  return moved(staging.releaseRoot);
}

export async function atomicWrite(file: string, data: string, mode = 0o600): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}-${randomUUID()}`;
  try {
    {
      await using handle = await fs.open(temporary, "wx", mode);
      await handle.writeFile(data);
      await handle.sync();
    }
    await fs.rename(temporary, file);
    await syncDirectoryIfSupported(path.dirname(file));
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

export function readTrial(prefix = resolvePrefix()): Promise<Trial | null> {
  return readJsonIfExists<Trial>(path.join(prefix, "releases", ".trial"));
}

type TrialWait = { signal: AbortSignal; prefix: string };
export async function launcherTrial(request: { buildId: string | null } | TrialWait) {
  const send = new AbortController();
  const signal = "signal" in request ? request.signal : send.signal;
  await using frames = on(process, "message", { signal, close: ["disconnect"] });
  if ("buildId" in request) {
    const ready = { type: "openclaw.ready", buildId: request.buildId };
    process.send!(ready, (error) => error && send.abort(error));
  } else {
    const current = await readTrial(request.prefix);
    if (!process.connected || current?.phase !== "trial") {
      return current;
    }
  }
  for await (const [frame] of frames) {
    const message = asNullableRecord(frame);
    if (message?.type === "openclaw.trial" && "trial" in message) {
      // SAFETY: the launcher is the only peer on this private Node IPC channel and sends its trial record.
      return message.trial as Trial | null;
    }
    if (message?.type === "openclaw.stop" && "signal" in request) {
      break;
    }
  }
  return null;
}

export function writeTrial(trial: Trial, prefix = resolvePrefix()): Promise<void> {
  return atomicWrite(path.join(prefix, "releases", ".trial"), JSON.stringify(trial));
}

export async function removeTrial(prefix = resolvePrefix()): Promise<void> {
  await fs.rm(path.join(prefix, "releases", ".trial"), { force: true });
  await syncDirectoryIfSupported(path.join(prefix, "releases"));
}

export async function createTrialPending(
  input: Pick<
    Trial,
    "runId" | "target" | "previous" | "version" | "buildId" | "acceptCapabilities"
  >,
  prefix = resolvePrefix(),
): Promise<Trial> {
  const previous = await readTrial(prefix);
  if (previous?.phase === "trial" || previous?.phase === "restoring") {
    throw new Error(`An update trial is already ${previous.phase} (${previous.runId}).`);
  }
  const config = resolveConfigPath(process.env);
  const trial: Trial = { ...input, v: 2, phase: "pending", createdAt: 0, attempts: 0, config };
  await writeTrial(trial, prefix);
  return trial;
}

function ownerDead(lock: Record<string, unknown>): boolean {
  return (
    isLockOwnerDefinitelyStale({ payload: lock }) ||
    (lock.starttime === undefined &&
      typeof lock.pid === "number" &&
      Number.isSafeInteger(lock.pid) &&
      lock.pid > 0 &&
      typeof lock.startedAt === "number" &&
      typeof lock.deadlineMs === "number" &&
      Date.now() - lock.startedAt > lock.deadlineMs)
  );
}

export async function readUpdateLock(
  prefix = resolvePrefix(),
): Promise<(UpdateLock & { dead: boolean }) | null> {
  const lock = await readJsonIfExists<UpdateLock>(path.join(prefix, "releases", ".update.lock"));
  return lock ? { ...lock, dead: ownerDead(lock) } : null;
}

type UpdateLockAcquisition =
  | { acquired: true; lock: UpdateLock; release: () => Promise<void>; reclaimedRunId?: string }
  | { acquired: false; lock: UpdateLock };

export async function acquireUpdateLock(
  input: Pick<UpdateLock, "runId" | "deadlineMs">,
  prefix = resolvePrefix(),
  expected?: UpdateLock,
): Promise<UpdateLockAcquisition> {
  const file = path.join(prefix, "releases", ".update.lock");
  await fs.mkdir(path.dirname(file), { recursive: true });
  const lock: UpdateLock = {
    ...input,
    pid: process.pid,
    startedAt: Date.now(),
    starttime: getFileLockProcessStartTime(process.pid),
  };
  let reclaimedRunId: string | undefined;
  const reclaimableLock = (payload: unknown) => {
    const incumbent = asNullableRecord(payload);
    return incumbent &&
      (!expected || Object.entries(expected).every(([key, value]) => incumbent[key] === value)) &&
      ownerDead(incumbent)
      ? incumbent
      : null;
  };
  try {
    const held = await acquireFileLock(file, {
      managerKey: "openclaw.update.prepare",
      lockPath: file,
      payload: () => lock,
      retry: { retries: 0 },
      staleRecovery: "remove-if-unchanged",
      shouldReclaim: ({ payload }) => Boolean(reclaimableLock(payload)),
      shouldRemoveStaleLock: ({ payload }) => {
        const incumbent = reclaimableLock(payload);
        if (incumbent && typeof incumbent.runId === "string") {
          reclaimedRunId = incumbent.runId;
        }
        return Boolean(incumbent);
      },
      retainOnExit: true,
    });
    return { acquired: true, lock, release: () => held.release(), reclaimedRunId };
  } catch (error) {
    if (hasErrnoCode(error, "file_lock_timeout") || hasErrnoCode(error, "file_lock_stale")) {
      const incumbent = await readUpdateLock(prefix);
      if (incumbent) {
        return { acquired: false, lock: incumbent };
      }
    }
    throw error;
  }
}

export async function retireDeadUpdateLock(
  lock: Awaited<ReturnType<typeof readUpdateLock>>,
  prefix = resolvePrefix(),
) {
  if (lock?.dead) {
    const { runId, pid, startedAt, deadlineMs, starttime } = lock;
    const expected = { runId, pid, startedAt, deadlineMs, starttime };
    const held = await acquireUpdateLock({ runId, deadlineMs: 0 }, prefix, expected);
    if (held.acquired) {
      await held.release();
    }
  }
}

export async function switchLink(target: string, prefix = resolvePrefix()): Promise<void> {
  const slot = path.join(prefix, "openclaw");
  if (!(await fs.stat(slot).catch(ignoreMissingPath))) {
    const temporary = path.join(prefix, `.openclaw.release-link-${process.pid}-${randomUUID()}`);
    await fs.symlink(path.resolve(prefix, target), temporary, "junction");
    if (process.platform === "win32") {
      await fs.stat(path.join(temporary, "package.json")).catch(async (cause: unknown) => {
        await fs.unlink(temporary).catch(ignoreMissingPath);
        const { UpdatePreMutationError } = await import("../infra/update-pre-mutation-error.js");
        const text =
          "Windows could not open the link needed for this update. Your current installation is still in place. If you’re using SSH, retry the update in PowerShell directly on the Windows PC.";
        throw new UpdatePreMutationError("release-link-unavailable", text, { cause });
      });
    }
    await fs.rm(slot, { force: true });
    await fs.rename(temporary, slot);
    await syncDirectoryIfSupported(prefix);
    return;
  }
  const { capturePackageReleaseSlot, switchPackageReleaseLink } =
    await import("../infra/package-release-slot.js");
  const capture = await capturePackageReleaseSlot(slot);
  if (capture.kind !== "link") {
    throw new Error(`${slot} is not a release link.`);
  }
  await switchPackageReleaseLink({
    slot,
    target: process.platform === "win32" ? path.resolve(prefix, target) : target,
    expected: capture,
    assertCurrent: () => {},
  });
}

export async function collectReleases(
  prefix = resolvePrefix(),
  options: { env?: NodeJS.ProcessEnv; keep?: readonly string[]; reclaimSurplus?: boolean } = {},
) {
  const trial = await readTrial(prefix);
  const { env, keep = [], reclaimSurplus } = options;
  const targets = trial ? [trial.target, trial.previous].map((p) => path.resolve(prefix, p)) : [];
  const { collectPackageReleases } = await import("../infra/package-release-retention.js");
  const { resolveOpenClawPackageRootSync } = await import("../infra/openclaw-root.js");
  const updater = reclaimSurplus && resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  return collectPackageReleases({
    prefix,
    env,
    slot: path.join(prefix, "openclaw"),
    keep: [...keep, ...targets, ...(updater ? [updater] : [])],
    reclaimSurplus: Boolean(reclaimSurplus && trial?.v === 2),
  });
}
