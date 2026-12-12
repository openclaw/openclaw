import path from "node:path";
import { resolveStateDir } from "../config/state-dir.js";
import { getNodeTrustedWritableAncestors } from "./node-filesystem-policy.js";
import { getSealedRuntimeSecureTempRoot } from "./sealed-runtime-registry.js";

/** Preferred shared OpenClaw temp root on POSIX systems when ownership and permissions are safe. */
export const DEFAULT_POSIX_TMP_ROOT = "/tmp/openclaw";

type SecureDirStat = {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  mode?: number;
  uid?: number;
};

/** Injectable filesystem/platform hooks for resolving the preferred temp root in tests. */
export type ResolvePreferredOpenClawTmpDirOptions = {
  accessSync?: (path: string, mode?: number) => void;
  chmodSync?: (path: string, mode: number) => void;
  getuid?: () => number | undefined;
  lstatSync?: (path: string) => SecureDirStat;
  mkdirSync?: (path: string, opts: { recursive: boolean; mode?: number }) => void;
  platform?: NodeJS.Platform;
  preferredDir?: string;
  /** Captured state fallback for filesystem work dispatched to another isolate. */
  stateDir?: string;
  /** Coordination roots stay shared. Worker scratch must pass the child process's strict admission. */
  purpose?: "workspace" | "coordination" | "worker";
  tmpdir?: () => string;
  warn?: (message: string) => void;
};

type ResolveSecureTempRoot =
  typeof import("@openclaw/fs-safe/secure-temp-root").resolveSecureTempRoot;

let resolveSecureTempRootRuntime: ResolveSecureTempRoot | undefined;
declare const SEALED_RUNTIME_BUILD: boolean;

function loadResolveSecureTempRoot(): ResolveSecureTempRoot {
  if (resolveSecureTempRootRuntime) {
    return resolveSecureTempRootRuntime;
  }
  const injected = getSealedRuntimeSecureTempRoot();
  if (injected) {
    resolveSecureTempRootRuntime = injected;
    return injected;
  }
  if (typeof SEALED_RUNTIME_BUILD === "boolean" && SEALED_RUNTIME_BUILD) {
    throw new Error("sealed temp-root runtime was not registered before use");
  }
  // Keep browser imports safe; load the Node-only resolver when a temp root is needed.
  if (typeof process.getBuiltinModule !== "function") {
    throw new Error("Node module loading is unavailable for secure temp-root resolution");
  }
  const require = process.getBuiltinModule("module").createRequire(import.meta.url);
  const fsSafeTemp =
    require("@openclaw/fs-safe/secure-temp-root") as typeof import("@openclaw/fs-safe/secure-temp-root");
  resolveSecureTempRootRuntime = fsSafeTemp.resolveSecureTempRoot;
  return resolveSecureTempRootRuntime;
}

function isAndroidAppPrivateTempRoot(root: string): boolean {
  const normalized = path.posix.normalize(root.split(path.sep).join("/"));
  return (
    normalized === "/data/user" ||
    normalized.startsWith("/data/user/") ||
    normalized === "/data/data" ||
    normalized.startsWith("/data/data/")
  );
}

function assertSafeTempAncestors(
  root: string,
  options: ResolvePreferredOpenClawTmpDirOptions,
  trustedWritableAncestors: readonly string[] | undefined,
): void {
  const platform = options.platform ?? process.platform;
  // fs-safe owns Windows ACL admission and Android's trusted system/app-group policy.
  if (platform === "win32" || platform === "android") {
    return;
  }
  const fs = process.getBuiltinModule("fs");
  const lstat = options.lstatSync ?? fs.lstatSync;
  // Supplied filesystem observations may describe virtual paths rather than host paths.
  const virtualFs = Boolean(options.lstatSync && options.lstatSync !== fs.lstatSync);
  // glibc Node on Android reports linux, so the platform skip above does not run.
  // App-private trees under /data/user and /data/data have system-owned ancestors
  // that are group-writable and cannot be chmod'd by the app.
  let observedRoot: string | undefined;
  if (virtualFs) {
    observedRoot = path.resolve(root);
  } else {
    try {
      observedRoot = fs.realpathSync.native(root);
    } catch {
      // Missing or unreachable roots keep the ancestor walk.
    }
  }
  if (observedRoot !== undefined && isAndroidAppPrivateTempRoot(observedRoot)) {
    return;
  }
  let ancestor = path.dirname(path.resolve(root));
  if (!virtualFs) {
    // Missing descendants need no admission, but their existing ancestors do.
    for (;;) {
      try {
        ancestor = fs.realpathSync.native(ancestor);
        break;
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") {
          throw error;
        }
        ancestor = path.dirname(ancestor);
      }
    }
  }
  for (let directory = ancestor; ; directory = path.dirname(directory)) {
    const stat = lstat(directory);
    const trustedAncestor =
      options.purpose !== "worker" &&
      trustedWritableAncestors?.includes(directory) &&
      stat.isDirectory() &&
      !stat.isSymbolicLink();
    if (
      stat.mode !== undefined &&
      (stat.mode & 0o022) !== 0 &&
      (stat.mode & 0o1000) === 0 &&
      !trustedAncestor
    ) {
      const home = process.env.HOME;
      const isHome = home && directory === (home.replace(/\/+$/, "") || "/");
      const quoted = isHome ? '"$HOME"' : `'${directory.replaceAll("'", "'\\''")}'`;
      throw new Error(
        `Directory ${isHome ? "$HOME" : JSON.stringify(directory)} is writable by group or others and has no sticky bit. Have its owner run chmod go-w ${quoted} for a private directory or chmod +t ${quoted} for a shared temp directory.`,
      );
    }
    if (path.dirname(directory) === directory) {
      return;
    }
  }
}

/** Select a private root with trusted ancestors before consumers create disposable workspaces. */
export function resolvePreferredOpenClawTmpDir(
  options: ResolvePreferredOpenClawTmpDirOptions = {},
): string {
  return resolvePreferredOpenClawTmpDirWithPolicy(options, getNodeTrustedWritableAncestors());
}

/** Resolve a temp root with the node policy already admitted by the calling isolate. */
export function resolvePreferredOpenClawTmpDirWithPolicy(
  options: ResolvePreferredOpenClawTmpDirOptions,
  trustedWritableAncestors: readonly string[] | undefined,
): string {
  const resolveRoot = loadResolveSecureTempRoot();
  const rootOptions = {
    ...options,
    preferredDir:
      options.preferredDir ?? process.env.OPENCLAW_INTERNAL_WORKER_TMPDIR ?? DEFAULT_POSIX_TMP_ROOT,
    fallbackPrefix: "openclaw",
    warningPrefix: "[openclaw]",
    unsafeFallbackLabel: "OpenClaw temp dir",
    skipPreferredOnWindows: true,
  };
  const root = resolveRoot(rootOptions);
  if (options.purpose === "coordination") {
    return root;
  }
  let rejected: unknown;
  try {
    assertSafeTempAncestors(root, options, trustedWritableAncestors);
    return root;
  } catch (error) {
    rejected = error;
  }
  const stateDir = options.stateDir ?? resolveStateDir();
  try {
    assertSafeTempAncestors(
      path.join(stateDir, "tmp", "openclaw"),
      options,
      trustedWritableAncestors,
    );
    const fallbackRoot = resolveRoot({
      ...rootOptions,
      preferredDir: undefined,
      tmpdir: () => path.join(stateDir, "tmp"),
    });
    assertSafeTempAncestors(fallbackRoot, options, trustedWritableAncestors);
    (options.warn ?? console.warn)(
      `[openclaw] ${String(rejected)} Using private state temp dir: ${fallbackRoot}`,
    );
    return fallbackRoot;
  } catch (error) {
    if (error instanceof Error && rejected instanceof Error && error.message === rejected.message) {
      throw error;
    }
    throw new Error(
      `No safe directory is available. Preferred directory: ${String(rejected)} State fallback ${JSON.stringify(stateDir)}: ${String(error)}`,
      { cause: error },
    );
  }
}

/** Inspect the same preferred/fallback roots without creating or repairing directories. */
export function resolveExistingPreferredOpenClawTmpDir(
  options: Pick<
    ResolvePreferredOpenClawTmpDirOptions,
    "preferredDir" | "tmpdir" | "platform" | "warn"
  > = {},
): string | undefined {
  const fs = process.getBuiltinModule("fs");
  const missing = new Error("No existing OpenClaw temp root.");
  try {
    // Supplying observations disables fs-safe's descriptor repair; creation is denied explicitly.
    return resolvePreferredOpenClawTmpDir({
      ...options,
      accessSync: fs.accessSync,
      lstatSync: fs.lstatSync,
      mkdirSync: () => {
        throw missing;
      },
    });
  } catch (error) {
    for (let cause = error; cause instanceof Error; cause = cause.cause) {
      if (cause === missing) {
        return undefined;
      }
    }
    throw error;
  }
}
