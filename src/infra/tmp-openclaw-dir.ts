import os from "node:os";
import path from "node:path";
import { resolveStateDir } from "../config/state-dir.js";
import { getNodeTrustedWritableAncestors } from "./node-filesystem-policy.js";
import { getSealedRuntimeSecureTempRoot } from "./sealed-runtime-registry.js";

export const DEFAULT_POSIX_TMP_ROOT = "/tmp/openclaw";

type SecureDirStat = {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  mode?: number;
  uid?: number;
};

export type ResolvePreferredOpenClawTmpDirOptions = {
  accessSync?: (path: string, mode?: number) => void;
  chmodSync?: (path: string, mode: number) => void;
  getuid?: () => number | undefined;
  lstatSync?: (path: string) => SecureDirStat;
  mkdirSync?: (path: string, opts: { recursive: boolean; mode?: number }) => void;
  platform?: NodeJS.Platform;
  preferredDir?: string;
  stateDir?: string;
  purpose?: "workspace" | "coordination" | "worker";
  tmpdir?: () => string;
  warn?: (message: string) => void;
};

export class UnsafeTempDirectoryError extends Error {}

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
  if (typeof process.getBuiltinModule !== "function") {
    throw new Error("Node module loading is unavailable for secure temp-root resolution");
  }
  const require = process.getBuiltinModule("module").createRequire(import.meta.url);
  const fsSafeTemp =
    require("@openclaw/fs-safe/secure-temp-root") as typeof import("@openclaw/fs-safe/secure-temp-root");
  resolveSecureTempRootRuntime = fsSafeTemp.resolveSecureTempRoot;
  return resolveSecureTempRootRuntime;
}

function assertSafeTempAncestors(
  root: string,
  options: ResolvePreferredOpenClawTmpDirOptions,
  trustedWritableAncestors: readonly string[] | undefined,
): void {
  const platform = options.platform ?? process.platform;
  if (platform === "win32" || platform === "android") {
    return;
  }
  const fs = process.getBuiltinModule("fs");
  const lstat = options.lstatSync ?? fs.lstatSync;
  let ancestor = path.dirname(path.resolve(root));
  if (!options.lstatSync || options.lstatSync === fs.lstatSync) {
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
      throw new UnsafeTempDirectoryError(
        `Directory ${isHome ? "$HOME" : JSON.stringify(directory)} is writable by group or others and has no sticky bit. Have its owner run chmod go-w ${quoted} for a private directory or chmod +t ${quoted} for a shared temp directory.`,
      );
    }
    if (path.dirname(directory) === directory) {
      return;
    }
  }
}

export function resolvePreferredOpenClawTmpDir(
  options: ResolvePreferredOpenClawTmpDirOptions = {},
): string {
  return resolvePreferredOpenClawTmpDirWithPolicy(options, getNodeTrustedWritableAncestors());
}

function prepareTempRootOptions(options: ResolvePreferredOpenClawTmpDirOptions) {
  const getuid = options.getuid;
  // Preferred and fallback admission must use the same captured user identity.
  const uid = getuid
    ? getuid()
    : (() => {
        try {
          return process.getuid?.();
        } catch {
          return undefined;
        }
      })();
  if (uid !== undefined && (!Number.isSafeInteger(uid) || uid < 0)) {
    throw new Error("Secure temp directory user identity is invalid.");
  }
  return {
    ...options,
    platform: options.platform ?? process.platform,
    getuid: () => uid,
    tmpdir: options.tmpdir ?? os.tmpdir,
    preferredDir:
      options.preferredDir ?? process.env.OPENCLAW_INTERNAL_WORKER_TMPDIR ?? DEFAULT_POSIX_TMP_ROOT,
    fallbackPrefix: "openclaw",
    warningPrefix: "[openclaw]",
    unsafeFallbackLabel: "OpenClaw temp dir",
    skipPreferredOnWindows: true,
  };
}

// Existing users can retain a fallback after a preferred root becomes usable.
// Inventory all owner-selected paths without probing, creating, or repairing them.
export function resolveOpenClawTmpDirCandidates(
  options: ResolvePreferredOpenClawTmpDirOptions = {},
): string[] {
  const prepared = prepareTempRootOptions(options);
  const joiner = prepared.platform === "win32" ? path.win32 : path;
  const uid = prepared.getuid();
  const suffix = uid === undefined ? prepared.fallbackPrefix : `${prepared.fallbackPrefix}-${uid}`;
  const candidates = [
    ...(prepared.preferredDir && prepared.platform !== "win32" ? [prepared.preferredDir] : []),
    joiner.join(prepared.tmpdir(), suffix),
    ...(options.purpose === "coordination"
      ? []
      : [joiner.join(options.stateDir ?? resolveStateDir(), "tmp", suffix)]),
  ];
  return [...new Set(candidates.map((candidate) => joiner.resolve(candidate)))];
}

export function resolvePreferredOpenClawTmpDirWithPolicy(
  options: ResolvePreferredOpenClawTmpDirOptions,
  trustedWritableAncestors: readonly string[] | undefined,
): string {
  const resolveRoot = loadResolveSecureTempRoot();
  const rootOptions = prepareTempRootOptions(options);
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
    const Failure = rejected instanceof UnsafeTempDirectoryError ? UnsafeTempDirectoryError : Error;
    throw new Failure(
      `No safe directory is available. Preferred directory: ${String(rejected)} State fallback ${JSON.stringify(stateDir)}: ${String(error)}`,
      { cause: error },
    );
  }
}

export function resolveExistingPreferredOpenClawTmpDir(
  options: Pick<
    ResolvePreferredOpenClawTmpDirOptions,
    "preferredDir" | "stateDir" | "tmpdir" | "platform" | "warn"
  > = {},
): string | undefined {
  const fs = process.getBuiltinModule("fs");
  const missing = new Error("No existing OpenClaw temp root.");
  try {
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
