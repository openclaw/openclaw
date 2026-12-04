import type { ReadOptions, ReadOptionsWithBuffer, ReadPosition } from "node:fs";
import type { FileReadResult } from "node:fs/promises";
import path from "node:path";
import { assertNoWindowsNetworkPath, readFileHandleBounded } from "@openclaw/fs-safe/advanced";
import { resolveInboundPathRoot } from "@openclaw/media-core/inbound-path-policy";
import { FsSafeError, openLocalFileSafely, root as openRoot } from "../infra/fs-safe.js";
import {
  canonicalizeContainmentRoot,
  canonicalizeForContainment,
} from "../infra/path-containment.js";
import { isPathInside } from "../infra/path-guards.js";
import { captureChannelReadScope } from "../shared/channel-read-authority.js";
import { settleCurrentReadPreparations } from "../shared/current-read-authority.js";
import { MEDIA_HARDLINK_MESSAGE } from "./hardlink-error.js";
import { getDefaultMediaLocalRoots } from "./local-roots.js";
import { MediaReferenceError, resolveInboundMediaReference } from "./media-reference.js";
import { formatMediaSize } from "./store.shared.js";

export type LocalMediaAccessErrorCode =
  | "hardlink"
  | "path-not-allowed"
  | "invalid-root"
  | "invalid-file-url"
  | "network-path-not-allowed"
  | "unsafe-bypass"
  | "unsupported-media-type"
  | "not-found"
  | "invalid-path"
  | "not-file";

export class LocalMediaAccessError extends Error {
  code: LocalMediaAccessErrorCode;

  constructor(code: LocalMediaAccessErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.name = "LocalMediaAccessError";
  }
}

/**
 * Lets core classify rejected content without changing loadWebMedia's public error code.
 * Removing this boundary would make detailed reply outcomes break plugin error handling.
 */
export class HostReadMediaTypeError extends LocalMediaAccessError {
  constructor(message: string) {
    super("path-not-allowed", message);
  }
}

export { getDefaultMediaLocalRoots as getDefaultLocalRootsCore };

type LocalMediaBoundaryOptions = {
  inboundRoots?: readonly string[];
  resolveRoots?: () => Promise<readonly string[]>;
  /** Additional source namespace fence; never grants access outside the policy roots. */
  sourceRoot?: string;
};

// Roots, inbound anchors, and requested media paths share one canonical spelling owner
// (src/infra/path-containment.ts), so a missing descendant of a symlinked state dir compares in
// the same spelling as its root.
const resolveCanonicalBoundaryPath = canonicalizeContainmentRoot;

/** Reports absence only for paths that already passed containment, so it reveals nothing outside. */
function localMediaNotFoundError(mediaPath: string, cause: unknown): LocalMediaAccessError {
  return new LocalMediaAccessError(
    "not-found",
    `Local media file not found: ${mediaPath}. The path is in an allowed folder, but the file ` +
      "or one of its parent folders does not exist; check the path or create the file.",
    { cause },
  );
}

export function localMediaReadError(
  err: unknown,
  mediaUrl: string,
  sourceReadCap: number,
): unknown {
  if (!(err instanceof FsSafeError)) {
    return err;
  }
  if (err.code === "hardlink") {
    return new LocalMediaAccessError("hardlink", MEDIA_HARDLINK_MESSAGE, { cause: err });
  }
  if (err.code === "too-large") {
    return new Error(`Media exceeds ${formatMediaSize(sourceReadCap)} limit`, {
      cause: err,
    });
  }
  if (err.code === "not-found") {
    return localMediaNotFoundError(mediaUrl, err);
  }
  if (err.code === "not-file") {
    return new LocalMediaAccessError("not-file", `Local media path is not a file: ${mediaUrl}`, {
      cause: err,
    });
  }
  if (err.code === "path-mismatch") {
    // fs-safe reports pre-open identity drift as path-mismatch; keep the
    // product-facing classification as an access denial, not a bad path.
    return new LocalMediaAccessError(
      "path-not-allowed",
      `Local media path is not under an allowed directory: ${mediaUrl}`,
      { cause: err },
    );
  }
  return new LocalMediaAccessError(
    "invalid-path",
    `Local media path is not safe to read: ${mediaUrl}`,
    { cause: err },
  );
}

function pathNotAllowedError(mediaPath: string): LocalMediaAccessError {
  // Same text whether or not the target exists, so denials never reveal outside files.
  return new LocalMediaAccessError(
    "path-not-allowed",
    `Local media path is not under an allowed directory: ${mediaPath}. ` +
      "Use a file inside the agent workspace or another allowed media folder.",
  );
}

/** Resolves an allowlist once for callers that validate several media paths. */
export async function resolveLocalMediaRoots(
  localRoots?: readonly string[],
): Promise<readonly string[]> {
  const roots = localRoots ?? getDefaultMediaLocalRoots();
  return await Promise.all(
    roots.map(async (root) => {
      const resolvedRoot = await resolveCanonicalBoundaryPath(root);
      if (resolvedRoot === path.parse(resolvedRoot).root) {
        throw new LocalMediaAccessError(
          "invalid-root",
          `Invalid localRoots entry (refuses filesystem root): ${root}. Pass a narrower directory.`,
        );
      }
      return resolvedRoot;
    }),
  );
}

/**
 * Missing files (for example, staged outbound media supplied by host-read callbacks) still need
 * symlink-aware containment in the roots' spelling; the reader reports existence later, and only
 * for paths that passed containment. Dangling links are judged by the location they name.
 */
async function resolveLocalMediaPathForContainment(
  mediaPath: string,
): Promise<{ path: string; danglingLink?: string } | undefined> {
  const resolved = await canonicalizeForContainment(mediaPath);
  // A ".." after a missing folder, or an unreadable or looping link, has no canonical target.
  return resolved.kind === "resolved"
    ? {
        path: resolved.path,
        ...(resolved.danglingLink ? { danglingLink: resolved.danglingLink } : {}),
      }
    : undefined;
}

function brokenLinkError(mediaPath: string, link: string, cause: unknown): LocalMediaAccessError {
  // Only reached when the link's target lies inside an allowed root, so naming it is safe.
  return new LocalMediaAccessError(
    "not-found",
    `Local media file not found: ${mediaPath}. ${link} is a symbolic link to a target that does ` +
      "not exist; fix the link or use the file's real path.",
    { cause },
  );
}

type ResolvedLocalMediaBoundary = {
  rejectHardlinks: boolean;
  roots: readonly string[] | "any";
  /** In-root dangling link on the path; a not-found open names it instead of the bare path. */
  danglingLink?: string;
};

type ManagedReferenceErrorPolicy = "ignore" | "reject";

async function resolveLocalMediaBoundary(
  mediaPath: string,
  localRoots: readonly string[] | "any" | undefined,
  managedReferenceErrors: ManagedReferenceErrorPolicy,
  options?: LocalMediaBoundaryOptions,
): Promise<ResolvedLocalMediaBoundary> {
  if (localRoots === "any") {
    return { rejectHardlinks: false, roots: "any" };
  }
  let inboundReference;
  try {
    inboundReference = await resolveInboundMediaReference(mediaPath);
  } catch (err) {
    if (managedReferenceErrors === "reject" && err instanceof MediaReferenceError) {
      throw new LocalMediaAccessError(err.code, err.message, { cause: err });
    }
    if (!(err instanceof MediaReferenceError)) {
      throw err;
    }
  }
  if (inboundReference) {
    return {
      rejectHardlinks: true,
      roots: await resolveLocalMediaRoots([path.dirname(inboundReference.physicalPath)]),
    };
  }
  try {
    assertNoWindowsNetworkPath(mediaPath, "Local media path");
  } catch (err) {
    throw new LocalMediaAccessError("network-path-not-allowed", (err as Error).message, {
      cause: err,
    });
  }
  const matchedInboundRoot = options?.inboundRoots?.length
    ? resolveInboundPathRoot({ filePath: mediaPath, roots: options.inboundRoots })
    : undefined;
  if (matchedInboundRoot) {
    // Channel inbound roots may contain whole-segment wildcards. Freeze the
    // matched root under the stable pre-wildcard anchor so an alias cannot
    // promote an outside directory into the authorized boundary.
    const [resolvedAnchor, resolvedRoot] = await settleCurrentReadPreparations([
      resolveCanonicalBoundaryPath(matchedInboundRoot.anchorRoot),
      resolveCanonicalBoundaryPath(matchedInboundRoot.matchedRoot),
    ] as const);
    if (!isPathInside(resolvedAnchor, resolvedRoot)) {
      throw pathNotAllowedError(mediaPath);
    }
    return {
      rejectHardlinks: true,
      roots: [resolvedRoot],
    };
  }
  const roots = localRoots ?? getDefaultMediaLocalRoots();
  const [containment, resolvedRoots] = await settleCurrentReadPreparations([
    resolveLocalMediaPathForContainment(mediaPath),
    options?.resolveRoots?.() ?? resolveLocalMediaRoots(roots),
  ] as const);
  if (!containment) {
    throw pathNotAllowedError(mediaPath);
  }
  const resolved = containment.path;
  const workspaceRootIndex = roots.findIndex((root) => path.basename(root) === "workspace");
  const workspaceRoot = roots[workspaceRootIndex];
  if (workspaceRoot) {
    const stateDir = await resolveCanonicalBoundaryPath(path.dirname(workspaceRoot));
    const rel = path.relative(stateDir, resolved);
    const firstSegment = rel.split(path.sep)[0] ?? "";
    if (rel && isPathInside(stateDir, resolved) && firstSegment.startsWith("workspace-")) {
      const agentWorkspace = path.join(stateDir, firstSegment);
      // Broad roots such as the shared temp directory must not authorize sibling workspaces.
      const hasScopedWorkspaceRoot =
        localRoots !== undefined &&
        resolvedRoots.some(
          (root) => isPathInside(agentWorkspace, root) && isPathInside(root, resolved),
        );
      if (!hasScopedWorkspaceRoot) {
        throw pathNotAllowedError(mediaPath);
      }
    }
  }
  for (const [index, resolvedRoot] of resolvedRoots.entries()) {
    const root = roots[index] ?? resolvedRoot;
    if (resolvedRoot === path.parse(resolvedRoot).root) {
      throw new LocalMediaAccessError(
        "invalid-root",
        `Invalid localRoots entry (refuses filesystem root): ${root}. Pass a narrower directory.`,
      );
    }
    if (isPathInside(resolvedRoot, resolved)) {
      return {
        rejectHardlinks: false,
        roots: resolvedRoots,
        ...(containment.danglingLink ? { danglingLink: containment.danglingLink } : {}),
      };
    }
  }

  throw pathNotAllowedError(mediaPath);
}

/** Verifies that a local media path is managed inbound media or lives under allowed roots. */
export async function assertLocalMediaAllowed(
  mediaPath: string,
  localRoots: readonly string[] | "any" | undefined,
  options?: LocalMediaBoundaryOptions,
): Promise<void> {
  await resolveLocalMediaBoundary(mediaPath, localRoots, "ignore", options);
}

/** Opens local media against one frozen root boundary without buffering its contents. */
export async function openLocalMediaFile(
  mediaPath: string,
  localRoots: readonly string[] | "any" | undefined,
  options: LocalMediaBoundaryOptions & {
    maxBytes: number;
    /** Local copies of remotely owned roots must not be read through ancestor aliases. */
    excludedRoots?: readonly string[];
  },
) {
  const readScope = captureChannelReadScope();
  readScope?.assertCurrent();
  const [boundary, excludedRoots] = await settleCurrentReadPreparations([
    resolveLocalMediaBoundary(mediaPath, localRoots, "reject", options),
    options.excludedRoots?.length ? resolveLocalMediaRoots(options.excludedRoots) : [],
  ] as const);
  readScope?.assertCurrent();
  const opened = await (
    options.sourceRoot
      ? openRoot(options.sourceRoot, {
          symlinks: "follow-parents-within-root",
        }).then((root) => root.open(path.relative(root.rootDir, path.resolve(mediaPath))))
      : openLocalFileSafely({ filePath: mediaPath })
  ).catch((error: unknown) => {
    if (boundary.danglingLink && error instanceof FsSafeError && error.code === "not-found") {
      throw brokenLinkError(mediaPath, boundary.danglingLink, error);
    }
    throw error;
  });
  try {
    if (excludedRoots.some((root) => isPathInside(root, opened.realPath))) {
      throw new LocalMediaAccessError(
        "path-not-allowed",
        `Local media path belongs to a remote workspace: ${mediaPath}`,
      );
    }
    if (
      boundary.roots !== "any" &&
      !boundary.roots.some((resolvedRoot) => isPathInside(resolvedRoot, opened.realPath))
    ) {
      throw pathNotAllowedError(mediaPath);
    }
    if (boundary.rejectHardlinks && opened.stat.nlink > 1) {
      throw new FsSafeError("hardlink", MEDIA_HARDLINK_MESSAGE);
    }
    if (opened.stat.size > options.maxBytes) {
      throw new FsSafeError(
        "too-large",
        `file exceeds limit of ${options.maxBytes} bytes (got ${opened.stat.size})`,
      );
    }
    readScope?.assertCurrent();
    return opened;
  } catch (error) {
    await opened[Symbol.asyncDispose]();
    throw error;
  }
}

/** Opens, revalidates, and bounded-reads local media against one frozen root boundary. */
export async function readLocalMediaFile(
  mediaPath: string,
  localRoots: readonly string[] | "any" | undefined,
  options: Parameters<typeof openLocalMediaFile>[2],
): Promise<Buffer> {
  const readScope = captureChannelReadScope();
  await using opened = await openLocalMediaFile(mediaPath, localRoots, options);
  if (!readScope) {
    return await readFileHandleBounded(opened.handle, options.maxBytes);
  }
  const guardedHandle = {
    fd: opened.handle.fd,
    async read<T extends NodeJS.ArrayBufferView = Buffer>(
      bufferOrOptions?: T | ReadOptionsWithBuffer<T>,
      offsetOrOptions?: number | null | ReadOptions,
      length?: number | null,
      position?: ReadPosition | null,
    ): Promise<FileReadResult<T>> {
      readScope.assertCurrent();
      const result = ArrayBuffer.isView(bufferOrOptions)
        ? typeof offsetOrOptions === "object" && offsetOrOptions !== null
          ? await opened.handle.read(bufferOrOptions, offsetOrOptions)
          : await opened.handle.read(bufferOrOptions, offsetOrOptions, length, position)
        : await opened.handle.read<T>(bufferOrOptions);
      readScope.assertCurrent();
      return result;
    },
  };
  return await readFileHandleBounded(guardedHandle, options.maxBytes);
}
