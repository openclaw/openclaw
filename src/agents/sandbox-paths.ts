/**
 * Sandbox input path normalization and boundary checks.
 *
 * Handles host paths, file URLs, temporary media paths, and workspace root assertions.
 */
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import {
  assertNoPathAliasEscape,
  assertNoWindowsNetworkPath,
  hasEncodedFileUrlSeparator,
  resolveAbsolutePathForRead,
  resolvePathPrefix,
  resolveRootPath,
  safeFileURLToPath,
  type PathAliasPolicy,
} from "@openclaw/fs-safe/advanced";
import { isWindowsDrivePath } from "@openclaw/fs-safe/archive";
import { isPassThroughRemoteMediaSource } from "@openclaw/media-core/media-source-url";
import { FsSafeError } from "../infra/fs-safe.js";
import { respellUnderRoot } from "../infra/path-containment.js";
import { canAccess } from "../infra/path-existence.js";
import { isPathInside } from "../infra/path-guards.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { MEDIA_HARDLINK_MESSAGE } from "../media/hardlink-error.js";
import { resolveConfigDir, shortenHomePath } from "../utils.js";
import { resolveHostRootAsync } from "./workspace-write-scope.js";

const DATA_URL_RE = /^data:/i;
const SANDBOX_CONTAINER_WORKDIR = "/workspace";
const MANAGED_MEDIA_SUBDIRS = new Set(["outbound"]);

/** Consume one file-reference prefix while preserving remaining literal @ bytes. */
export function normalizeFileReferencePrefix(filePath: string): string {
  const referenced = filePath.startsWith("@") ? filePath.slice(1) : filePath;
  // Paths cross multiple tool/guard/bridge resolvers. Escape the remaining
  // prefix so later resolution cannot reinterpret the selected filename.
  return referenced.startsWith("@") ? `./${referenced}` : referenced;
}

export function normalizeSandboxInputPath(filePath: string): string {
  const normalized = normalizeFileReferencePrefix(filePath);
  if (normalized === "~") {
    return os.homedir();
  }
  if (normalized.startsWith("~/")) {
    return os.homedir() + normalized.slice(1);
  }
  return normalized;
}

/** True when the path is absolute for the current platform or a Windows drive path (e.g. C:\\...), even if path.isAbsolute is false under POSIX rules. */
function hostPathLooksAbsolute(expanded: string): boolean {
  return path.isAbsolute(expanded) || isWindowsDrivePath(expanded);
}

export function resolveSandboxInputPath(filePath: string, cwd: string): string {
  const expanded = normalizeSandboxInputPath(filePath);
  // Drive-letter paths first: on Unix path.isAbsolute is false for C:/...; on Windows we still normalize.
  if (isWindowsDrivePath(expanded)) {
    return path.win32.normalize(expanded);
  }
  if (path.isAbsolute(expanded)) {
    return expanded;
  }
  return path.resolve(cwd, expanded);
}

export function resolveSandboxPath(params: { filePath: string; cwd: string; root: string }): {
  resolved: string;
  relative: string;
} {
  const resolved = resolveSandboxInputPath(params.filePath, params.cwd);
  const rootResolved = path.resolve(params.root);
  const relative = path.relative(rootResolved, resolved);
  if (
    relative === ".." ||
    relative.startsWith("../") ||
    relative.startsWith("..\\") ||
    path.isAbsolute(relative) ||
    isWindowsDrivePath(relative)
  ) {
    throw markHostRootEscape(
      new Error(`Path escapes sandbox root (${shortenHomePath(rootResolved)}): ${params.filePath}`),
    );
  }
  return { resolved, relative };
}

const HOST_ROOT_ESCAPE = Symbol.for("openclaw.hostRootEscape");

/**
 * Tag a rejection as coming from the host workspace root. Sandbox filesystem bridges
 * enforce their own mount boundary and leave their rejections untagged, so callers can
 * tell the two apart without reading the message text.
 */
export function markHostRootEscape<E>(error: E): E {
  try {
    if (error instanceof Error && Object.isExtensible(error)) {
      Object.defineProperty(error, HOST_ROOT_ESCAPE, { value: true });
    }
  } catch {
    // Diagnostic annotation must never replace the original rejection.
  }
  return error;
}

/** True when a rejection came from the host workspace root rather than a container mount. */
export function isHostRootEscapeError(error: unknown): error is Error {
  try {
    return error instanceof Error && Reflect.get(error, HOST_ROOT_ESCAPE) === true;
  } catch {
    return false;
  }
}

function rethrowHostPathAliasError(error: unknown): never {
  // Only the direct host validator calls this. fs-safe reports escape kinds as
  // messages; bridge errors never enter this classifier. Other alias and I/O
  // failures must keep their own explanation.
  if (isPathBoundaryEscapeError(error, "sandbox root")) {
    throw markHostRootEscape(error);
  }
  throw error;
}

/** Classify fs-safe's untyped escape errors only at a known validator boundary. */
export function isPathBoundaryEscapeError(
  error: unknown,
  boundary: "sandbox root" | "workspace root",
): error is Error {
  return (
    error instanceof Error &&
    /^(?:Path escapes|Path resolves outside|Symlink escapes) (sandbox root|workspace root) \(/.exec(
      error.message,
    )?.[1] === boundary
  );
}

async function resolveRawPathViaExistingAncestor(rawPath: string): Promise<string> {
  try {
    // Kernel traversal checks search permissions even inside symlink targets;
    // native realpath alone can erase a denied directory followed by '..'.
    if (await canAccess(rawPath)) {
      return (await resolveAbsolutePathForRead(rawPath, { symlinks: "follow" })).canonicalPath;
    }
  } catch {
    // The prefix resolver owns missing paths and the original error contract.
  }
  const { existingPath, unresolvedSegments } = await resolvePathPrefix(rawPath);
  return path.resolve(existingPath, ...unresolvedSegments);
}

export async function assertSandboxPath(params: {
  filePath: string;
  cwd: string;
  root: string;
  allowLinkedWorktrees?: boolean;
  allowFinalSymlinkForUnlink?: boolean;
  allowFinalHardlinkForUnlink?: boolean;
  directoryOnly?: boolean;
}): Promise<ReturnType<typeof resolveSandboxPath> & { directoryExists?: boolean }> {
  const root = params.allowLinkedWorktrees
    ? await resolveHostRootAsync(params.root, resolveSandboxInputPath(params.filePath, params.cwd))
    : path.resolve(params.root);
  const cwd = path.resolve(params.cwd);
  let resolutionCwd = cwd;
  let filePath = params.filePath;
  const expanded = normalizeSandboxInputPath(filePath);
  if (process.platform !== "win32" && !isWindowsDrivePath(expanded)) {
    const rootPromise = resolveRawPathViaExistingAncestor(root);
    const [rootCanonical, canonicalCwd] = await Promise.all([
      rootPromise,
      cwd === root ? rootPromise : resolveRawPathViaExistingAncestor(cwd),
    ]);
    resolutionCwd = path.resolve(root, path.relative(rootCanonical, canonicalCwd));
    // Only caller-owned prefixes may change spelling. Canonicalizing the input
    // itself would admit unrelated external links pointing into the workspace.
    const prefixes: [string, string][] = [
      [cwd, resolutionCwd],
      [root, root],
      [rootCanonical, root],
    ];
    if (path.isAbsolute(expanded) && isPathInside(rootCanonical, canonicalCwd)) {
      const rootAlias = path.resolve(cwd, path.relative(canonicalCwd, rootCanonical));
      // Cwd may itself link deeper into the root; its ancestors are trusted only
      // after proving the candidate has the recorded root's canonical identity.
      if (
        !prefixes.some(([prefix]) => prefix === rootAlias) &&
        (await resolveRawPathViaExistingAncestor(rootAlias)) === rootCanonical
      ) {
        prefixes.push([rootAlias, root]);
      }
    }
    for (const [prefix, replacement] of prefixes.toSorted((a, b) => b[0].length - a[0].length)) {
      if (expanded === prefix) {
        filePath = replacement;
        break;
      }
      const prefixWithSeparator = prefix.endsWith(path.sep) ? prefix : `${prefix}${path.sep}`;
      if (expanded.startsWith(prefixWithSeparator)) {
        // Preserve raw '..' and trailing separators for the path guards below.
        const separator = replacement.endsWith(path.sep) ? "" : path.sep;
        filePath = `${replacement}${separator}${expanded.slice(prefixWithSeparator.length)}`;
        break;
      }
    }
  }
  const resolved = resolveSandboxPath({ filePath, cwd: resolutionCwd, root });
  const rawPath = normalizeSandboxInputPath(filePath);
  const policy: PathAliasPolicy = {
    allowFinalSymlinkForUnlink: params.allowFinalSymlinkForUnlink,
    allowFinalHardlinkForUnlink: params.allowFinalHardlinkForUnlink,
  };
  // Callers retain the lexical result; both it and POSIX symlink/.. traversal must be safe.
  const paths = new Set([resolved.resolved]);
  if (process.platform !== "win32") {
    paths.add(path.isAbsolute(rawPath) ? rawPath : `${resolutionCwd}${path.sep}${rawPath}`);
  }
  let directoryExists: boolean | undefined;
  for (const absolutePath of paths) {
    const boundary = { absolutePath, rootPath: root, boundaryLabel: "sandbox root", policy };
    if (params.directoryOnly) {
      // The traversal already observes the type. Only file callers need a hardlink check.
      const { kind } = await resolveRootPath(boundary).catch(rethrowHostPathAliasError);
      if (kind !== "directory" && kind !== "missing") {
        throw new Error(`Sandbox path is not a directory: ${params.filePath}`);
      }
      directoryExists ??= kind === "directory";
    } else {
      await assertNoPathAliasEscape(boundary).catch(rethrowHostPathAliasError);
    }
  }
  return directoryExists === undefined ? resolved : { ...resolved, directoryExists };
}

export function assertMediaNotDataUrl(media: string): void {
  const raw = media.trim();
  if (DATA_URL_RE.test(raw)) {
    throw new Error("data: URLs are not supported for media. Use buffer instead.");
  }
}

export function resolveManagedMediaRoot(candidate: string): string | undefined {
  const expanded = normalizeSandboxInputPath(candidate);
  if (!hostPathLooksAbsolute(expanded)) {
    return undefined;
  }
  const mediaRoot = path.join(resolveConfigDir(), "media");
  const resolvedMediaRoot = path.resolve(mediaRoot);
  const resolvedExpanded = path.resolve(expanded);
  if (
    resolvedExpanded === resolvedMediaRoot ||
    !isPathInside(resolvedMediaRoot, resolvedExpanded)
  ) {
    return undefined;
  }
  const relative = path.relative(resolvedMediaRoot, resolvedExpanded);
  const firstSegment = relative.split(path.sep)[0] ?? "";
  return MANAGED_MEDIA_SUBDIRS.has(firstSegment) || firstSegment.startsWith("tool-")
    ? path.join(resolvedMediaRoot, firstSegment)
    : undefined;
}

export async function resolveAllowedManagedMediaPath(
  candidate: string,
): Promise<string | undefined> {
  const managedMediaRoot = path.resolve(resolveConfigDir(), "media");
  const expanded = normalizeSandboxInputPath(candidate);
  if (!hostPathLooksAbsolute(expanded)) {
    return undefined;
  }
  // Same owner spelling as the tmp root above, so an aliased config dir still matches.
  const lexical = path.resolve(expanded);
  const resolved = isPathInside(managedMediaRoot, lexical)
    ? lexical
    : ((await respellUnderRoot(managedMediaRoot, expanded)) ?? lexical);
  if (!resolveManagedMediaRoot(resolved)) {
    return undefined;
  }
  await assertNoPathAliasEscape({
    absolutePath: resolved,
    rootPath: managedMediaRoot,
    boundaryLabel: "managed media root",
  }).catch((error: unknown) => {
    if (
      error instanceof Error &&
      error.message.startsWith("Hardlinked path is not allowed under managed media root (")
    ) {
      throw new FsSafeError("hardlink", MEDIA_HARDLINK_MESSAGE, { cause: error });
    }
    throw error;
  });
  return resolved;
}

export async function resolveSandboxedMediaSource(params: {
  media: string;
  sandboxRoot: string;
  containerWorkdir?: string;
}): Promise<string> {
  const raw = params.media.trim();
  if (!raw) {
    return raw;
  }
  if (isPassThroughRemoteMediaSource(raw)) {
    return raw;
  }
  const normalizedContainerWorkdir = path.posix.normalize(
    (params.containerWorkdir ?? SANDBOX_CONTAINER_WORKDIR).replace(/\\/g, "/"),
  );
  const containerWorkdir = normalizedContainerWorkdir.replace(/\/+$/, "") || "/";
  let candidate = raw;
  if (/^file:/i.test(candidate)) {
    const workspaceMappedFromUrl = mapContainerWorkspaceFileUrl({
      fileUrl: candidate,
      sandboxRoot: params.sandboxRoot,
      containerWorkdir,
    });
    if (workspaceMappedFromUrl) {
      candidate = workspaceMappedFromUrl;
    } else {
      try {
        candidate = safeFileURLToPath(candidate);
      } catch (err) {
        throw new Error(`Invalid file:// URL for sandboxed media: ${(err as Error).message}`, {
          cause: err,
        });
      }
    }
  }
  const containerWorkspaceMapped = mapContainerWorkspacePath({
    candidate,
    sandboxRoot: params.sandboxRoot,
    containerWorkdir,
  });
  if (containerWorkspaceMapped) {
    candidate = containerWorkspaceMapped;
  }
  assertNoWindowsNetworkPath(candidate, "Sandbox media path");
  const tmpMediaPath = await resolveAllowedTmpMediaPath({
    candidate,
    sandboxRoot: params.sandboxRoot,
  });
  if (tmpMediaPath) {
    return tmpMediaPath;
  }
  const managedMediaPath = await resolveAllowedManagedMediaPath(candidate);
  if (managedMediaPath) {
    return managedMediaPath;
  }
  const sandboxResult = await assertSandboxPath({
    filePath: candidate,
    cwd: params.sandboxRoot,
    root: params.sandboxRoot,
  });
  return sandboxResult.resolved;
}

function mapContainerWorkspaceFileUrl(params: {
  fileUrl: string;
  sandboxRoot: string;
  containerWorkdir: string;
}): string | undefined {
  const parsed = URL.parse(params.fileUrl);
  if (parsed?.protocol !== "file:") {
    return undefined;
  }
  const host = parsed.hostname.trim().toLowerCase();
  if (host && host !== "localhost") {
    return undefined;
  }
  if (hasEncodedFileUrlSeparator(parsed.pathname)) {
    return undefined;
  }
  // Backend workdirs are container paths; parse the URL directly so Windows hosts
  // can still map Linux-style file URLs to their actual sandbox workspace.
  let normalizedPathname: string;
  try {
    normalizedPathname = decodeURIComponent(parsed.pathname).replace(/\\/g, "/");
  } catch {
    return undefined;
  }
  return mapContainerWorkspacePath({
    candidate: normalizedPathname,
    sandboxRoot: params.sandboxRoot,
    containerWorkdir: params.containerWorkdir,
  });
}

function mapContainerWorkspacePath(params: {
  candidate: string;
  sandboxRoot: string;
  containerWorkdir: string;
}): string | undefined {
  const normalized = params.candidate.replace(/\\/g, "/");
  if (normalized === params.containerWorkdir) {
    return path.resolve(params.sandboxRoot);
  }
  const prefix = params.containerWorkdir === "/" ? "/" : `${params.containerWorkdir}/`;
  if (!normalized.startsWith(prefix)) {
    return undefined;
  }
  const rel = normalized.slice(prefix.length);
  return path.resolve(params.sandboxRoot, ...rel.split("/").filter(Boolean));
}

async function resolveAllowedTmpMediaPath(params: {
  candidate: string;
  sandboxRoot: string;
}): Promise<string | undefined> {
  const candidateIsAbsolute = hostPathLooksAbsolute(normalizeSandboxInputPath(params.candidate));
  if (!candidateIsAbsolute) {
    return undefined;
  }
  const openClawTmpDir = path.resolve(resolvePreferredOpenClawTmpDir());
  const requested = resolveSandboxInputPath(params.candidate, params.sandboxRoot);
  // Re-spell through the containment owner so /private/tmp and /tmp (or any aliased prefix)
  // compare as one location; a lexically inside path keeps its spelling so the alias-escape
  // walk below reports links that leave the root.
  const lexical = path.resolve(requested);
  const resolved = isPathInside(openClawTmpDir, lexical)
    ? lexical
    : ((await respellUnderRoot(openClawTmpDir, requested)) ?? lexical);
  if (!isPathInside(openClawTmpDir, resolved)) {
    return undefined;
  }
  await assertNoPathAliasEscape({
    absolutePath: resolved,
    rootPath: openClawTmpDir,
    boundaryLabel: "tmp root",
  });
  return resolved;
}
