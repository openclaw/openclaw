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
import { getDefaultMediaLocalRoots } from "./local-roots.js";
import { MediaReferenceError, resolveInboundMediaReference } from "./media-reference.js";

export type LocalMediaAccessErrorCode =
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

export type HostReadMediaTypeErrorReason = "unsupported" | "epub-invalid";

export class HostReadMediaTypeError extends LocalMediaAccessError {
  readonly reason: HostReadMediaTypeErrorReason;

  constructor(message: string, reason: HostReadMediaTypeErrorReason = "unsupported") {
    super("path-not-allowed", message);
    this.reason = reason;
  }
}

export { getDefaultMediaLocalRoots as getDefaultLocalRootsCore };

type LocalMediaBoundaryOptions = {
  inboundRoots?: readonly string[];
  resolveRoots?: () => Promise<readonly string[]>;
  sourceRoot?: string;
};

const resolveCanonicalBoundaryPath = canonicalizeContainmentRoot;

export function localMediaNotFoundError(mediaPath: string, cause: unknown): LocalMediaAccessError {
  return new LocalMediaAccessError(
    "not-found",
    `Local media file not found: ${mediaPath}. The path is in an allowed folder, but the file ` +
      "or one of its parent folders does not exist; check the path or create the file.",
    { cause },
  );
}

function pathNotAllowedError(mediaPath: string): LocalMediaAccessError {
  return new LocalMediaAccessError(
    "path-not-allowed",
    `Local media path is not under an allowed directory: ${mediaPath}. ` +
      "Use a file inside the agent workspace or another allowed media folder.",
  );
}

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

async function resolveLocalMediaPathForContainment(
  mediaPath: string,
): Promise<{ path: string; danglingLink?: string } | undefined> {
  const resolved = await canonicalizeForContainment(mediaPath);
  return resolved.kind === "resolved"
    ? {
        path: resolved.path,
        ...(resolved.danglingLink ? { danglingLink: resolved.danglingLink } : {}),
      }
    : undefined;
}

function brokenLinkError(mediaPath: string, link: string, cause: unknown): LocalMediaAccessError {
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

export async function assertLocalMediaAllowed(
  mediaPath: string,
  localRoots: readonly string[] | "any" | undefined,
  options?: LocalMediaBoundaryOptions,
): Promise<void> {
  await resolveLocalMediaBoundary(mediaPath, localRoots, "ignore", options);
}

export async function openLocalMediaFile(
  mediaPath: string,
  localRoots: readonly string[] | "any" | undefined,
  options: LocalMediaBoundaryOptions & {
    maxBytes: number;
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
      throw new FsSafeError("hardlink", "hardlinked path not allowed");
    }
    if (opened.stat.size > options.maxBytes) {
      throw new FsSafeError(
        "too-large",
        `file exceeds limit of ${options.maxBytes} bytes (got ${opened.stat.size})`,
        { details: { sizeBytes: opened.stat.size } },
      );
    }
    readScope?.assertCurrent();
    return opened;
  } catch (error) {
    await opened[Symbol.asyncDispose]();
    throw error;
  }
}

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
