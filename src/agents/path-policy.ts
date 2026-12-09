/**
 * Shared workspace and sandbox path boundary helpers.
 *
 * Converts validated absolute or relative inputs into root-relative paths without allowing boundary escapes.
 */
import path from "node:path";
import { URL } from "node:url";
import { hasEncodedFileUrlSeparator, trySafeFileURLToPath } from "@openclaw/fs-safe/advanced";
import { isWindowsDrivePath } from "@openclaw/fs-safe/archive";
import { pathExistsSync } from "../infra/fs-safe.js";
import { normalizeWindowsPathPreservingCase } from "../infra/path-guards.js";
import { normalizeFileReferencePrefix, resolveSandboxInputPath } from "./sandbox-paths.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.types.js";

/** Compare resolved runtime paths using the declared root's syntax, never the host OS. */
export function relativePathInsideSandboxRoot(root: string, target: string): string | null {
  const windows = !root.startsWith("/") && path.win32.isAbsolute(root);
  const syntax = windows ? path.win32 : path.posix;
  const normalize = windows ? normalizeWindowsPathPreservingCase : path.posix.normalize;
  const normalizedRoot = normalize(root);
  const normalizedTarget = normalize(target);
  if (
    !syntax.isAbsolute(normalizedRoot) ||
    !syntax.isAbsolute(normalizedTarget) ||
    (windows &&
      (path.win32.parse(normalizedRoot).root === "\\" ||
        path.win32.parse(normalizedTarget).root === "\\"))
  ) {
    return null;
  }
  const relative = syntax.relative(normalizedRoot, normalizedTarget);
  return relative === ".." || relative.startsWith(`..${syntax.sep}`) || syntax.isAbsolute(relative)
    ? null
    : relative;
}

/** Select the deepest admitted mapping without replacing a supplied miss with a host fallback. */
export function resolveSandboxPathMapping<
  T extends { readonly hostRoot: string; readonly containerRoot: string },
>(mappings: readonly T[], target: string): { mapping: T; hostPath: string } | null {
  let selected: { mapping: T; hostPath: string; relative: string } | undefined;
  for (const mapping of mappings) {
    const relative = relativePathInsideSandboxRoot(mapping.containerRoot, target);
    // A shorter relative suffix means a deeper root after normalization. Equal
    // roots retain the backend's ordering, including protected mount precedence.
    if (relative === null || (selected && relative.length >= selected.relative.length)) {
      continue;
    }
    const separator = mapping.containerRoot.startsWith("/") ? "/" : "\\";
    selected = {
      mapping,
      relative,
      hostPath: path.resolve(mapping.hostRoot, ...relative.split(separator)),
    };
  }
  return selected ? { mapping: selected.mapping, hostPath: selected.hostPath } : null;
}

type RelativePathOptions = {
  allowRoot?: boolean;
  cwd?: string;
};

function toRelativePathUnderRoot(
  root: string,
  candidate: string,
  options: RelativePathOptions = {},
  sandbox = false,
): string {
  const resolvedInput = resolveSandboxInputPath(candidate, options.cwd ?? root);

  const windows = process.platform === "win32";
  const syntax = windows ? path.win32 : path;
  const rootResolved = syntax.resolve(root);
  const resolvedCandidate = syntax.resolve(resolvedInput);
  // Strip extended-length Windows prefixes without lowercasing the relative
  // path that callers use to create files. win32.relative already ignores case.
  const relative = syntax.relative(
    windows ? normalizeWindowsPathPreservingCase(rootResolved) : rootResolved,
    windows ? normalizeWindowsPathPreservingCase(resolvedCandidate) : resolvedCandidate,
  );
  const targetsRoot = relative === "" || relative === ".";
  if (targetsRoot && options.allowRoot) {
    return "";
  }
  // Absolute results catch Windows drive-relative oddities after normalization.
  if (
    targetsRoot ||
    relative === ".." ||
    relative.startsWith("../") ||
    relative.startsWith("..\\") ||
    syntax.isAbsolute(relative)
  ) {
    const boundary = sandbox ? `sandbox root (${rootResolved})` : "workspace root";
    throw new Error(`Path escapes ${boundary}: ${candidate}`);
  }
  return relative;
}

/** Return a workspace-relative path after rejecting boundary escapes. */
export function toRelativeWorkspacePath(
  root: string,
  candidate: string,
  options?: RelativePathOptions,
): string {
  return toRelativePathUnderRoot(root, candidate, options);
}

/** Return a sandbox-relative path, including the sandbox root in boundary errors. */
export function toRelativeSandboxPath(root: string, candidate: string): string {
  return toRelativePathUnderRoot(root, candidate, undefined, true);
}

/** Resolve a user-supplied path against `cwd` using the sandbox input rules. */
export function resolvePathFromInput(filePath: string, cwd: string): string {
  return path.normalize(resolveSandboxInputPath(filePath, cwd));
}

/** The second possible spelling when a relative @ mention names a literal file. */
export function literalAtPathCandidate(filePath: string): string | undefined {
  if (!filePath.startsWith("@")) {
    return undefined;
  }
  const stripped = filePath.slice(1);
  if (
    !stripped ||
    stripped === "~" ||
    stripped.startsWith("~/") ||
    stripped.startsWith("~\\") ||
    /^file:\/\//i.test(stripped) ||
    path.posix.isAbsolute(stripped) ||
    path.win32.isAbsolute(stripped)
  ) {
    // Absolute/home/URL mentions must reach existing workspace guards unchanged.
    return undefined;
  }
  // `./` preserves literal @ through legacy resolvers without breaking TUI mentions.
  return `./${filePath}`;
}

/** Disambiguate an existing literal relative filename from `@` file-reference shorthand. */
export function preserveAtPrefixedRelativePath(filePath: string, cwd: string): string;
export function preserveAtPrefixedRelativePath(
  filePath: string,
  cwd: string,
  bridge: SandboxFsBridge | undefined,
  signal?: AbortSignal,
): string | Promise<string>;
export function preserveAtPrefixedRelativePath(
  filePath: string,
  cwd: string,
  bridge?: SandboxFsBridge,
  signal?: AbortSignal,
): string | Promise<string> {
  const literalPath = literalAtPathCandidate(filePath);
  if (!literalPath) {
    return filePath;
  }
  let literalAncestor = filePath;
  while (true) {
    const parent = path.dirname(literalAncestor);
    if (parent === "." || parent === literalAncestor) {
      break;
    }
    literalAncestor = parent;
  }
  const ancestorPath = literalAncestor === filePath ? undefined : `./${literalAncestor}`;
  const mountedHostPath = bridge?.resolvePath({ filePath: literalPath, cwd }).hostPath;
  if (!bridge || mountedHostPath) {
    const hostPath = mountedHostPath ?? path.resolve(cwd, literalPath);
    const ancestorHostPath = ancestorPath
      ? bridge
        ? bridge.resolvePath({ filePath: ancestorPath, cwd }).hostPath
        : path.resolve(cwd, ancestorPath)
      : undefined;
    return pathExistsSync(hostPath) || (ancestorHostPath && pathExistsSync(ancestorHostPath))
      ? literalPath
      : filePath;
  }
  signal?.throwIfAborted();
  return bridge
    .stat({ filePath: literalPath, cwd, signal })
    .then(async (stat) =>
      stat || (ancestorPath && (await bridge.stat({ filePath: ancestorPath, cwd, signal })))
        ? literalPath
        : filePath,
    );
}

export function resolveContainerPathCandidate(filePath: string): string {
  let candidate = normalizeFileReferencePrefix(filePath);
  if (/^file:\/\//i.test(candidate)) {
    const localFilePath = trySafeFileURLToPath(candidate);
    if (localFilePath) {
      candidate = localFilePath;
    } else {
      // Windows rejects posix-style file:///workspace/... in fileURLToPath; map via URL pathname
      // when it clearly refers to the container workdir (same idea as sandbox-paths).
      let parsed: URL;
      try {
        parsed = new URL(candidate);
      } catch {
        return filePath;
      }
      if (parsed.protocol !== "file:") {
        return filePath;
      }
      const host = parsed.hostname.trim().toLowerCase();
      if (host && host !== "localhost") {
        return filePath;
      }
      if (hasEncodedFileUrlSeparator(parsed.pathname)) {
        return filePath;
      }
      let normalizedPathname: string;
      try {
        normalizedPathname = decodeURIComponent(parsed.pathname).replace(/\\/g, "/");
      } catch {
        return filePath;
      }
      candidate = normalizedPathname;
    }
  }
  return candidate;
}

export function mapContainerPathToWorkspaceRoot(params: {
  filePath: string;
  root: string;
  containerWorkdir?: string;
}): string {
  const candidate = resolveContainerPathCandidate(params.filePath);
  const mapped = params.containerWorkdir
    ? resolveSandboxPathMapping(
        [{ hostRoot: params.root, containerRoot: params.containerWorkdir }],
        candidate,
      )
    : null;
  return mapped?.hostPath ?? candidate;
}

export function resolveToolPathAgainstWorkspaceRoot(params: {
  filePath: string;
  root: string;
  containerWorkdir?: string;
}): string {
  const mapped = mapContainerPathToWorkspaceRoot(params);
  const candidate = normalizeFileReferencePrefix(mapped);
  if (isWindowsDrivePath(candidate)) {
    return path.win32.normalize(candidate);
  }
  if (path.isAbsolute(candidate)) {
    return path.resolve(candidate);
  }
  return path.resolve(params.root, candidate || ".");
}
