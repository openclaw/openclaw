import { AsyncLocalStorage } from "node:async_hooks";
import { isUtf8 } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import { normalizeSupportDiagnosticErrorCode } from "../logging/diagnostic-support-redaction.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { waitForCommandSpawn } from "../process/exec-spawn.js";
import { runCommandBuffered, spawnCommand } from "../process/exec.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../utils/absolute-deadline.js";
import { ignoreMissingPath } from "./errno.js";
import { isPathInside } from "./fs-safe.js";
import { UpdatePreMutationError } from "./update-pre-mutation-error.js";
import { decodeUtf8Chunks } from "./utf8-input.js";

export const PKG_INSPECTION_TIMEOUT_MS = 30_000;

const PACMAN_QUERY = ["pacman", "-Qql"] as const;
const PACKAGE_OWNERS = [
  {
    platform: "freebsd",
    manager: "pkg",
    label: "FreeBSD pkg",
    command: ["/usr/sbin/pkg", "-N", "query", "-a", "%Fp"],
    env: { ALIAS: "query=query", PKG_ENABLE_PLUGINS: "no" },
    guidance: "Update it through pkg or the Ports deployment that owns it",
  },
  {
    platform: "linux",
    manager: "pacman",
    label: "pacman",
    command: PACMAN_QUERY,
    env: undefined,
    guidance: "Update with `pacman -Syu` or your AUR helper",
  },
] as const;

function packageOwner() {
  return PACKAGE_OWNERS.find((owner) => owner.platform === process.platform);
}

type InspectionOperation = "pkg query" | "pacman query" | "lstat" | "realpath" | "path inspection";
type InspectionDiagnostic = { operation: InspectionOperation } & (
  | { code?: string }
  | { budgetMs: number }
);

export class SystemPackageOwnershipError extends UpdatePreMutationError {
  readonly owned: boolean;
  constructor(
    kind: "owned-install" | "ownership-unavailable",
    source: "database" | "paths" = "database",
    diagnostic?: InspectionDiagnostic,
  ) {
    const owner = packageOwner() ?? PACKAGE_OWNERS[0];
    const code =
      diagnostic && "code" in diagnostic
        ? normalizeSupportDiagnosticErrorCode(diagnostic.code)
        : undefined;
    // Facts truncate messages to 200 characters; keep the safe owning failure first.
    const prefix = !diagnostic
      ? ""
      : "budgetMs" in diagnostic
        ? `${owner.label} inspection exhausted its shared ${diagnostic.budgetMs} ms budget during ${diagnostic.operation}. `
        : `${owner.label} inspection failed during ${diagnostic.operation}${code ? ` (${code})` : ""}. `;
    super(
      `${owner.manager}-${kind}`,
      prefix +
        (kind === "owned-install"
          ? `This installation contains files installed by ${owner.label}. ${owner.guidance}; openclaw update will not replace package-owned files.`
          : source === "paths"
            ? `${owner.label} paths could not be inspected completely. Check access to the registered package directories and installation paths, and resolve any inspection timeout before retrying.`
            : `${owner.label} ${code === "ENOENT" ? "executable was not found. Package ownership could not be verified." : `ownership could not be verified. Restore access to the active ${owner.manager} database and configuration, then retry.`}`),
    );
    this.owned = kind === "owned-install";
  }
}

export type SystemPackageOwnershipInspection = ReturnType<
  typeof createSystemPackageOwnershipInspection
>;

const SNAPSHOT_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_ROWS = 250_000;
const DIRECTORY_BUDGET = 50_000;
const LARGE_PACMAN_INVENTORY = Symbol("stream pacman inventory");
const warnedUnavailableQuery = Promise.resolve(null);
type Inventory = string[] | typeof LARGE_PACMAN_INVENTORY | null;
const ownershipRuns = new AsyncLocalStorage<{
  packageQueries: Map<string, Promise<Inventory>>;
  warnedQueries: WeakSet<Promise<Inventory>>;
}>();

/** Share unavailable backends only until this update operation settles. */
export function withSystemPackageOwnershipRun<T>(run: () => Promise<T>): Promise<T> {
  return ownershipRuns.run({ packageQueries: new Map(), warnedQueries: new WeakSet() }, run);
}

function readPackageFiles(
  owner: NonNullable<ReturnType<typeof packageOwner>>,
  timeoutMs: number,
  run: ReturnType<typeof ownershipRuns.getStore>,
  key: string,
): Promise<Inventory> {
  if (!run) {
    return queryPackageFiles(owner, timeoutMs);
  }
  const { packageQueries } = run;
  return getOrCreatePromise(packageQueries, key, async () => {
    const files = await queryPackageFiles(owner, timeoutMs);
    if (files !== null && packageQueries.get(key) !== warnedUnavailableQuery) {
      packageQueries.delete(key);
    }
    return files;
  });
}

function invalidPackageFile(file: string) {
  return !path.isAbsolute(file) || containsAsciiControlCharacter(file);
}

async function queryPackageFiles(
  owner: NonNullable<ReturnType<typeof packageOwner>>,
  timeoutMs: number,
): Promise<Inventory> {
  // -N prevents the base-system pkg launcher from bootstrapping. Pin the builtin
  // query: pkg expands aliases once, and plugin initialization precedes dispatch.
  const result = await runCommandBuffered([...owner.command], {
    timeoutMs,
    env: owner.env,
    maxOutputBytes: { stdout: SNAPSHOT_BYTES, stderr: 64 * 1024 },
  });
  if (result.termination === "error" && extractErrorCode(result.error) === "ENOENT") {
    return null;
  }
  if (
    owner.manager === "pacman" &&
    result.termination === "output-limit" &&
    result.outputLimitStream === "stdout" &&
    !result.error &&
    result.stderr.length === 0
  ) {
    return LARGE_PACMAN_INVENTORY;
  }
  // pkg may emit a config error with exit 0; only complete, silent output is authoritative.
  const output = result.stdout.toString("utf8");
  const files = output === "" ? [] : output.slice(0, -1).split("\n", SNAPSHOT_ROWS + 1);
  if (
    result.termination !== "exit" ||
    result.code !== 0 ||
    result.stderr.length !== 0 ||
    !isUtf8(result.stdout) ||
    (output !== "" && !output.endsWith("\n")) ||
    (owner.manager === "pkg" && files.length > SNAPSHOT_ROWS) ||
    files.some(invalidPackageFile)
  ) {
    throw new SystemPackageOwnershipError("ownership-unavailable", "database", {
      operation: `${owner.manager} query`,
      ...(result.termination === "timeout"
        ? { budgetMs: timeoutMs }
        : { code: extractErrorCode(result.error) }),
    });
  }
  return files.length > SNAPSHOT_ROWS ? LARGE_PACMAN_INVENTORY : files;
}

// The synchronous command output observer cannot backpressure asynchronous path lookups.
// Read the owned stdout pipe a batch at a time, without queueing the rest of the inventory.
async function scanPacmanFiles(timeoutMs: number, visit: (files: string[]) => Promise<void>) {
  const child = spawnCommand([...PACMAN_QUERY], {
    stdin: "ignore",
    buffer: { stdout: false },
    maxBuffer: 64 * 1024,
    encoding: "buffer",
    stripFinalNewline: false,
    reject: false,
    timeout: timeoutMs,
    executionTimeoutMs: timeoutMs,
    killDescendants: true,
  });
  // Broker admission can fail before its pipes exist.
  void child.catch(() => {});
  let pending = "";
  try {
    await waitForCommandSpawn(child);
    if (!child.stdout) {
      throw new Error("Missing pacman stdout");
    }
    for await (const chunk of decodeUtf8Chunks(child.stdout, "pacman inventory")) {
      const rows = chunk.split("\n");
      rows[0] = pending + rows[0];
      pending = rows.pop()!;
      // Limit an unterminated record, not the total size of a healthy inventory.
      if (pending.length > SNAPSHOT_BYTES || rows.some(invalidPackageFile)) {
        throw new Error("Invalid pacman inventory");
      }
      await visit(rows);
    }
    const result = await child;
    if (result.failed || result.exitCode !== 0 || result.stderr.length || pending) {
      throw new SystemPackageOwnershipError("ownership-unavailable", "database", {
        operation: "pacman query",
        ...(result.timedOut ? { budgetMs: timeoutMs } : { code: result.code }),
      });
    }
  } finally {
    if (child.nodeChildProcess.exitCode === null && child.nodeChildProcess.signalCode === null) {
      child.kill();
    }
    await child;
  }
}

const log = createSubsystemLogger("update");

/** One planning snapshot; create a fresh inspection before installation effects. */
export function createSystemPackageOwnershipInspection(
  timeoutMs = PKG_INSPECTION_TIMEOUT_MS,
  options: {
    onWarning?: (message: string) => void;
  } = {},
) {
  const run = ownershipRuns.getStore();
  const owner = packageOwner();
  let files: Promise<Inventory> | undefined;
  let unavailable = false;
  const directories = new Map<string, Promise<{ resolved: string; missing: boolean }>>();
  let directoryKeyBytes = 0;
  const assertions = new Map<string, Promise<void>>();
  const budget = Number.isFinite(timeoutMs)
    ? Math.min(PKG_INSPECTION_TIMEOUT_MS, Math.max(1, timeoutMs))
    : PKG_INSPECTION_TIMEOUT_MS;
  // Query and all path lookups share one short budget, independent of the
  // package manager's potentially much longer installation timeout.
  let deadline: number | undefined;
  let pathReads = 0;
  const read = async <T>(
    source: "database" | "paths",
    label: InspectionOperation,
    operation: () => Promise<T>,
  ) => {
    try {
      const value = await awaitWithinDeadline(() => {
        if (source === "paths" && owner?.manager === "pkg" && ++pathReads > DIRECTORY_BUDGET) {
          throw new SystemPackageOwnershipError("ownership-unavailable", "paths");
        }
        return operation();
      }, deadline);
      if (value !== ABSOLUTE_DEADLINE_EXPIRED) {
        return value;
      }
    } catch (error) {
      if (error instanceof SystemPackageOwnershipError) {
        throw error;
      }
      throw new SystemPackageOwnershipError("ownership-unavailable", source, {
        operation: label,
        code: extractErrorCode(error),
      });
    }
    throw new SystemPackageOwnershipError("ownership-unavailable", source, {
      operation: label,
      budgetMs: budget,
    });
  };
  // Cache ancestor resolution too; registered entries refer to the entry itself,
  // so resolve its parent without following a final file symlink.
  const canonicalDirectory = (
    directory: string,
  ): Promise<{ resolved: string; missing: boolean }> => {
    // Bound retained lookups, not the total amount of work a valid pacman inventory can need.
    if (owner?.manager === "pacman" && !directories.has(directory)) {
      const bytes = directory.length * 2;
      if (directories.size >= DIRECTORY_BUDGET || directoryKeyBytes + bytes > SNAPSHOT_BYTES) {
        directories.clear();
        directoryKeyBytes = 0;
      }
      directoryKeyBytes += bytes;
    }
    return getOrCreatePromise(directories, directory, async () => {
      const parent = path.dirname(directory);
      // A missing ancestor has no on-disk descendants that can introduce another symlink.
      const base =
        owner?.manager === "pacman" && parent !== directory
          ? await canonicalDirectory(parent)
          : undefined;
      if (!base?.missing) {
        const stat = await read("paths", "lstat", () =>
          fs.lstat(directory).catch((error: unknown) => ignoreMissingPath(error) ?? null),
        );
        if (stat) {
          return {
            resolved: await read("paths", "realpath", () => fs.realpath(directory)),
            missing: false,
          };
        }
      }
      if (parent === directory) {
        throw new SystemPackageOwnershipError("ownership-unavailable", "paths");
      }
      return {
        resolved: path.join(
          (base ?? (await canonicalDirectory(parent))).resolved,
          path.basename(directory),
        ),
        missing: true,
      };
    });
  };
  const canonicalEntry = async (file: string) =>
    path.join((await canonicalDirectory(path.dirname(file))).resolved, path.basename(file));
  const assertUnowned = async (lexicalRoot: string, entryOnly: boolean) => {
    if (!owner) {
      return;
    }
    const queryKey = JSON.stringify([owner.manager, process.env.PATH]);
    // Start cached work inside the deadline guard.
    const inventory = await read(
      "database",
      `${owner.manager} query`,
      () => (files ??= readPackageFiles(owner, budget, run, queryKey)),
    );
    if (inventory === null) {
      return;
    }
    const matches = (candidate: string, file: string) =>
      entryOnly ? candidate === file : isPathInside(candidate, file);
    let owned = false;
    let pathError: SystemPackageOwnershipError | undefined;
    let rootEntry: string | undefined;
    let canonicalRoot: string | undefined;
    const visit = async (rows: string[]) => {
      if (owned) {
        return;
      }
      if (rows.some((file) => matches(lexicalRoot, file))) {
        owned = true;
        return;
      }
      if (pathError) {
        return;
      }
      try {
        rootEntry ??= await canonicalEntry(lexicalRoot);
        canonicalRoot ??= entryOnly ? rootEntry : (await canonicalDirectory(lexicalRoot)).resolved;
        for (const file of rows) {
          const canonicalFile = await canonicalEntry(file);
          // The root symlink entry itself may be owned independently of its referent.
          if (canonicalFile === rootEntry || matches(canonicalRoot, canonicalFile)) {
            owned = true;
            return;
          }
        }
      } catch (error) {
        if (!(error instanceof SystemPackageOwnershipError)) {
          throw error;
        }
        // A lexical owner in a later batch still takes precedence over an inaccessible directory.
        pathError = error;
      }
    };
    if (inventory === LARGE_PACMAN_INVENTORY) {
      try {
        await read("database", "pacman query", () =>
          scanPacmanFiles(Math.max(1, deadline! - Date.now()), visit),
        );
      } catch (error) {
        // The bounded probe succeeded but the complete query failed. As with a failed
        // buffered query, other phases in this run should neither retry it nor warn again.
        if (run?.packageQueries.get(queryKey) === warnedUnavailableQuery) {
          return;
        }
        run?.packageQueries.set(queryKey, warnedUnavailableQuery);
        throw error;
      }
    } else {
      await visit(inventory);
    }
    if (owned) {
      throw new SystemPackageOwnershipError("owned-install");
    }
    if (pathError) {
      throw pathError;
    }
  };
  const inspect = (root: string | null | undefined, entryOnly = false) => {
    if (!owner || !root || unavailable) {
      return Promise.resolve();
    }
    const resolvedRoot = path.resolve(root);
    return getOrCreatePromise(assertions, `${entryOnly}:${resolvedRoot}`, async () => {
      deadline ??= Date.now() + budget;
      if (Date.now() >= deadline) {
        throw new SystemPackageOwnershipError("ownership-unavailable", "paths", {
          operation: "path inspection",
          budgetMs: budget,
        });
      }
      return assertUnowned(resolvedRoot, entryOnly);
    }).catch((error: unknown) => {
      if (!(error instanceof SystemPackageOwnershipError) || error.owned) {
        throw error;
      }
      if (unavailable) {
        return;
      }
      unavailable = true;
      if (files && run?.warnedQueries.has(files)) {
        return;
      }
      if (files) {
        run?.warnedQueries.add(files);
      }
      const warn = options.onWarning ?? ((message: string) => log.warn(message));
      warn(`${error.message} Continuing without verified system-package ownership.`);
    });
  };
  return {
    assertUnowned: (root: string | null | undefined) => inspect(root),
    assertEntryUnowned: (file: string) => inspect(file, true),
  };
}
