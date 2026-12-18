import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireFileLock, type FileLockHandle } from "@openclaw/fs-safe/file-lock";
import { root as openLockRoot } from "@openclaw/fs-safe/root";
import { hasUnjoinedWork } from "./managed-child-process.mts";
import { isRecord } from "./record-shared.mjs";
import { findRepoRoot } from "./repo-root.mjs";
import type { WithDistArtifactOwnership } from "./runtime-artifact-contract.js";

const DIST_ARTIFACT_LOCK_PATH = ".artifacts/dist-artifacts.lock";
const LOCK_POLL_MS = 500;
type ArtifactOwner = { directory: string; claim?: string; unjoinedError?: Error };
let inheritedOwner: ArtifactOwner | undefined;
const activeOwner = new AsyncLocalStorage<ArtifactOwner>();

export function resolveDistArtifactLockPath(rootDir: string) {
  return path.join(findRepoRoot(rootDir) ?? rootDir, DIST_ARTIFACT_LOCK_PATH);
}

function hasPendingArtifactChildren(directory: string, ownClaim?: string) {
  return fs
    .readdirSync(directory)
    .some((name) => name === "unjoined" || (name.startsWith("child-") && name !== ownClaim));
}

export function assertDistArtifactWorkJoined(rootDir: string) {
  const directory = resolveDistArtifactLockPath(fs.realpathSync(rootDir));
  const owner = activeOwner.getStore() ?? inheritedOwner;
  if (owner?.directory !== directory) {
    throw new Error("Artifact work requires the current checkout owner");
  }
  if (owner.unjoinedError !== undefined) {
    throw owner.unjoinedError;
  }
  if (hasPendingArtifactChildren(directory, owner.claim)) {
    throw new Error(`[dist artifacts] child cleanup unverified; retained ${directory}`);
  }
}

function retainUnjoinedDistArtifactWork(owner: ArtifactOwner, error: unknown) {
  if (owner.unjoinedError !== undefined) {
    return owner.unjoinedError;
  }
  if (hasUnjoinedWork(error)) {
    owner.unjoinedError =
      error instanceof Error ? error : new Error("Unjoined artifact work", { cause: error });
    try {
      fs.writeFileSync(path.join(owner.directory, "unjoined"), "Child cleanup was not verified.\n");
    } catch (writeError) {
      owner.unjoinedError = new AggregateError(
        [error, writeError],
        "Could not record unjoined artifact work",
      );
    }
    return owner.unjoinedError;
  }
  return error;
}

export async function runOwnedDistArtifactEntry(
  script: string,
  args: string[],
  parentClaim?: string,
) {
  const directory = resolveDistArtifactLockPath(process.cwd());
  const claim = path.join(directory, parentClaim ?? `child-${process.pid}`);
  if (!parentClaim) {
    fs.writeFileSync(claim, "Awaiting child completion.\n", { flag: "wx" });
  }
  const owner: ArtifactOwner = { directory, claim: path.basename(claim) };
  inheritedOwner = owner;
  process.argv = [process.execPath, fileURLToPath(script), ...args];
  try {
    await activeOwner.run(owner, () => import(script));
  } catch (error) {
    throw retainUnjoinedDistArtifactWork(owner, error);
  } finally {
    if (
      !parentClaim &&
      (owner.unjoinedError === undefined || fs.existsSync(path.join(directory, "unjoined")))
    ) {
      fs.unlinkSync(claim);
    }
  }
}

export async function acquireDistArtifactOwnership(
  rootDir: string,
  wait = false,
  signal?: AbortSignal,
): Promise<FileLockHandle> {
  const directory = resolveDistArtifactLockPath(fs.realpathSync(rootDir));
  const ownerPath = path.join(directory, "owner.json");
  let reportedWait = false;
  let owner: unknown;
  let lock: FileLockHandle;
  try {
    fs.mkdirSync(directory, { recursive: true });
    const lockRoot = await openLockRoot(directory);
    while (true) {
      signal?.throwIfAborted();
      try {
        lock = await acquireFileLock(ownerPath, {
          lockPath: ownerPath,
          retainOnExit: true,
          lockRoot,
          payload: () => ({ pid: process.pid, startedAt: new Date().toISOString() }),
          timeoutMs: wait ? (signal ? LOCK_POLL_MS : Number.POSITIVE_INFINITY) : 0,
          retry: { minTimeout: LOCK_POLL_MS, maxTimeout: LOCK_POLL_MS, factor: 1 },
          staleRecovery: "fail-closed",
          shouldReclaim: ({ payload, nowMs, staleMs }) => {
            owner = payload;
            if (fs.existsSync(path.join(directory, "unjoined"))) {
              return true;
            }
            if (payload === null) {
              const pending = fs.statSync(ownerPath, { throwIfNoEntry: false });
              if (pending?.size === 0 && nowMs - pending.mtimeMs < staleMs) {
                return false;
              }
            }
            const pid =
              payload && typeof payload === "object" && "pid" in payload ? payload.pid : null;
            if (
              typeof pid !== "number" ||
              !Number.isSafeInteger(pid) ||
              pid <= 1 ||
              pid > 0x7fffffff
            ) {
              return true;
            }
            try {
              process.kill(pid, 0);
            } catch {
              return true;
            }
            if (!reportedWait) {
              console.error(`[dist artifacts] waiting for checkout ownership: ${directory}`);
              reportedWait = true;
            }
            return false;
          },
        });
        break;
      } catch (error) {
        if (
          !wait ||
          !signal ||
          !error ||
          typeof error !== "object" ||
          !("code" in error) ||
          error.code !== "file_lock_timeout"
        ) {
          throw error;
        }
      }
    }
  } catch (error) {
    if (signal?.aborted && error === signal.reason) {
      throw error;
    }
    if (!fs.existsSync(ownerPath)) {
      throw new Error(
        `Could not acquire ${directory}: ${String(error)}. Resolve this filesystem error and retry before stopping the Gateway.`,
        { cause: error },
      );
    }
    try {
      owner ??= JSON.parse(fs.readFileSync(ownerPath, "utf8"));
    } catch {}
    const record = isRecord(owner) ? owner : {};
    const pid = record.pid ?? "unknown";
    const started = record.startedAt ?? "unknown";
    const identity = record.startIdentity ?? record.starttime ?? "unknown";
    const lastSeen = record.heartbeatAt ?? record.heartbeat ?? started;
    const release =
      process.platform === "win32"
        ? `Remove-Item -LiteralPath '${directory.replaceAll("'", "''")}' -Recurse -Force`
        : `rm -rf -- '${directory.replaceAll("'", "'\\''")}'`;
    throw new Error(
      `Could not acquire ${directory}: retained by PID ${JSON.stringify(pid)}, started ${JSON.stringify(started)}, identity ${JSON.stringify(identity)}, last seen ${JSON.stringify(lastSeen)}. Inspect owner.json and verify all associated build/check processes, including detached descendants, have stopped; then run \`${release}\` to release and retry. PID death alone is not sufficient.`,
      { cause: error },
    );
  }
  if (signal?.aborted) {
    await lock.release();
    signal.throwIfAborted();
  }
  return lock;
}

export const withDistArtifactOwnership: WithDistArtifactOwnership = async (
  rootDir,
  run,
  signal,
) => {
  const directory = resolveDistArtifactLockPath(fs.realpathSync(rootDir));
  const currentOwner = activeOwner.getStore() ?? inheritedOwner;
  if (directory === currentOwner?.directory) {
    if (currentOwner.unjoinedError !== undefined) {
      throw currentOwner.unjoinedError;
    }
    signal?.throwIfAborted();
    try {
      return await run();
    } catch (error) {
      throw retainUnjoinedDistArtifactWork(currentOwner, error);
    }
  }
  const lock = await acquireDistArtifactOwnership(rootDir, true, signal);
  const owner: ArtifactOwner = { directory };
  try {
    signal?.throwIfAborted();
    return await activeOwner.run(owner, run);
  } catch (error) {
    throw retainUnjoinedDistArtifactWork(owner, error);
  } finally {
    if (owner.unjoinedError !== undefined || hasPendingArtifactChildren(directory)) {
      console.error(`[dist artifacts] child cleanup unverified; retained ${directory}`);
    } else {
      await lock.release();
    }
  }
};
