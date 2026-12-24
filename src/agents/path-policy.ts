import path from "node:path";
import { URL } from "node:url";
import { hasEncodedFileUrlSeparator, trySafeFileURLToPath } from "@openclaw/fs-safe/advanced";
import { isWindowsDrivePath } from "@openclaw/fs-safe/archive";
import { pathExistsSync } from "../infra/fs-safe.js";
import { canAccess } from "../infra/path-existence.js";
import { normalizeWindowsPathPreservingCase } from "../infra/path-guards.js";
import { runVolumeIo } from "../infra/volume-io.js";
import { normalizeFileReferencePrefix, resolveSandboxInputPath } from "./sandbox-paths.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.types.js";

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

export function resolveSandboxPathMapping<
  T extends { readonly hostRoot: string; readonly containerRoot: string },
>(mappings: readonly T[], target: string): { mapping: T; hostPath: string } | null {
  let selected: { mapping: T; hostPath: string; relative: string } | undefined;
  for (const mapping of mappings) {
    const relative = relativePathInsideSandboxRoot(mapping.containerRoot, target);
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
  const relative = syntax.relative(
    windows ? normalizeWindowsPathPreservingCase(rootResolved) : rootResolved,
    windows ? normalizeWindowsPathPreservingCase(resolvedCandidate) : resolvedCandidate,
  );
  const targetsRoot = relative === "" || relative === ".";
  if (targetsRoot && options.allowRoot) {
    return "";
  }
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

export function toRelativeWorkspacePath(
  root: string,
  candidate: string,
  options?: RelativePathOptions,
): string {
  return toRelativePathUnderRoot(root, candidate, options);
}

export function toRelativeSandboxPath(root: string, candidate: string): string {
  return toRelativePathUnderRoot(root, candidate, undefined, true);
}

export function resolvePathFromInput(filePath: string, cwd: string): string {
  return path.normalize(resolveSandboxInputPath(filePath, cwd));
}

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
    return undefined;
  }
  return `./${filePath}`;
}

export async function preserveLocalAtPrefixedRelativePath(
  filePath: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  const literalPath = literalAtPathCandidate(filePath);
  if (!literalPath) {
    return filePath;
  }
  const [literalAncestor = filePath] = filePath.split(process.platform === "win32" ? /[\\/]/ : "/");
  const ancestorPath = path.resolve(cwd, literalAncestor);
  return (await runVolumeIo(ancestorPath, () => canAccess(ancestorPath), signal))
    ? literalPath
    : filePath;
}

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
