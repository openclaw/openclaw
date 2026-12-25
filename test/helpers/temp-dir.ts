import fs from "node:fs";
import path from "node:path";
import { resolveTestTempRoot } from "../../src/test-utils/env.ts";

type TempDirCollection = string[] | Set<string>;
type RegisterTempDirCleanup = (cleanup: () => void) => unknown;

const canonicalSystemTempRoots = new Map<string, string>();

function resolveCanonicalSystemTempRoot(): string {
  const rawRoot = resolveTestTempRoot();
  const cachedRoot = canonicalSystemTempRoots.get(rawRoot);
  if (cachedRoot !== undefined) {
    return cachedRoot;
  }
  const canonicalRoot = fs.realpathSync.native(rawRoot);
  canonicalSystemTempRoots.set(rawRoot, canonicalRoot);
  return canonicalRoot;
}

interface TestTempDirTracker {
  readonly dirs: ReadonlySet<string>;
  make(prefix: string, root?: string): string;
  cleanup(this: void): void;
}

interface AutoCleanupTempDirTracker {
  readonly dirs: ReadonlySet<string>;
  make(prefix: string, root?: string): string;
}

export function makeTempDir(tempDirs: TempDirCollection, prefix: string, root?: string): string {
  const tempRoot = root ?? resolveCanonicalSystemTempRoot();
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  if (Array.isArray(tempDirs)) {
    tempDirs.push(dir);
  } else {
    tempDirs.add(dir);
  }
  return dir;
}

/**
 * The SQLite WAL guard stops a process that deletes the log of a database it still has open.
 * Synchronous cleanup cannot close database workers, so such a folder stays for the run's
 * temp root, which a process without open databases removes. Like the guard, Linux only.
 */
export function holdsOpenDatabase(dir: string): boolean {
  let root: string;
  let descriptors: string[];
  try {
    root = fs.realpathSync(dir) + path.sep;
    descriptors = fs.readdirSync("/proc/self/fd");
  } catch {
    return false;
  }
  return descriptors.some((descriptor) => {
    try {
      const file = fs.readlinkSync(`/proc/self/fd/${descriptor}`);
      return file.startsWith(root) && /-(?:wal|shm)$/u.test(file);
    } catch {
      return false;
    }
  });
}

export function cleanupTempDirs(tempDirs: TempDirCollection): void {
  const dirs = [...tempDirs];
  const errors: unknown[] = [];
  for (const dir of dirs) {
    try {
      if (!holdsOpenDatabase(dir)) {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      }
      if (Array.isArray(tempDirs)) {
        tempDirs.splice(tempDirs.indexOf(dir), 1);
      } else {
        tempDirs.delete(dir);
      }
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "Test temporary directory cleanup failed");
  }
}

export function createTempDirTracker(): TestTempDirTracker {
  const dirs = new Set<string>();
  return {
    dirs,
    make(prefix: string, root?: string): string {
      return makeTempDir(dirs, prefix, root);
    },
    cleanup(this: void): void {
      cleanupTempDirs(dirs);
    },
  };
}

export function useAutoCleanupTempDirTracker(
  registerCleanup: RegisterTempDirCleanup,
): AutoCleanupTempDirTracker {
  const tracker = createTempDirTracker();
  registerCleanup(tracker.cleanup);
  return tracker;
}
