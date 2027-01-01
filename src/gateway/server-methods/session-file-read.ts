import path from "node:path";
import { resolveSandboxPathMapping } from "../../agents/path-policy.js";
import type { SandboxWorkspaceFileRoot } from "../../agents/sandbox/registry-lifecycle.js";
import { expandFileToolPath, resolveToCwd } from "../../agents/sessions/tools/path-utils.js";
import { getAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { resolveAbsolutePathForRead, root as fsSafeRoot } from "../../infra/fs-safe.js";
import { isPathInside } from "../../infra/path-guards.js";
import type { SessionFileSandboxWorkspace } from "../session-file-workspace.js";
import { sessionMutationForbiddenError } from "../session-mutation-authorization-error.js";
import type { ReadFileConflict } from "../worker-environments/local-workspace-types.js";
import { WORKSPACE_PREVIEW_MAX_BYTES } from "../workspace-file-limits.js";
import { literalHomeRelativePath, type WorkspaceRoot } from "./workspace-fs.js";

export type SessionFileReadBoundary = {
  root?: string;
  fileRoot?: string;
  readRoot?: string;
  preparedRoot?: SandboxWorkspaceFileRoot | null;
  authorizeHostRead?: () => Promise<boolean>;
};

export function resolvePreparedSessionFileRoot(boundary: SessionFileReadBoundary) {
  return boundary.root &&
    boundary.preparedRoot !== undefined &&
    !boundary.readRoot &&
    !getAgentWorkspaceAccess(boundary.root)
    ? boundary.preparedRoot
    : undefined;
}

export function resolvePreviousSandboxFilePath(
  sandbox: SessionFileSandboxWorkspace,
  filePath: string,
  absolute: string,
): string | undefined {
  const previous = sandbox.previousHostRoot;
  return previous &&
    path.isAbsolute(expandFileToolPath(filePath)) &&
    !isPathInside(sandbox.hostRoot, absolute) &&
    isPathInside(previous, absolute) &&
    !resolveSandboxPathMapping([sandbox], absolute)
    ? path.join(sandbox.hostRoot, path.relative(previous, absolute))
    : undefined;
}

export async function prepareSessionFileReadPath(
  params: SessionFileReadBoundary & {
    filePath?: string;
    sandboxWorkspace?: SessionFileSandboxWorkspace;
    worktreeId?: string;
    historical?: boolean;
    assertCurrent: () => void;
    assertReadCurrent: () => void;
  },
): Promise<{
  path: string | null | undefined;
  readRoot?: string;
  readFileConflict?: ReadFileConflict;
  assertCurrent?: () => void;
}> {
  const sandbox = params.sandboxWorkspace;
  const absolute =
    params.filePath && params.root
      ? resolveToCwd(params.filePath, params.fileRoot ?? params.root)
      : undefined;
  const mapped =
    absolute && params.root && sandbox && !isPathInside(params.root, absolute)
      ? resolveSandboxPathMapping([sandbox], absolute)
      : null;
  let assertWorkspaceCurrent: (() => void) | undefined;
  const assertCurrent = () => {
    assertWorkspaceCurrent?.();
    params.assertReadCurrent();
    if (mapped && params.root && getAgentWorkspaceAccess(params.root)) {
      throw sessionMutationForbiddenError("Sandbox file backing is not on this Gateway");
    }
  };
  if (mapped) {
    assertCurrent();
  }
  let runtimeWorkspaceDir: string | undefined = sandbox?.runtimeWorkspaceDir;
  let backingRoot = sandbox?.hostRoot;
  let readRoot: string | undefined;
  let readFileConflict: ReadFileConflict | undefined;
  if (sandbox && params.worktreeId && params.root && !params.historical) {
    const { readLocalWorkspacePath } =
      await import("../worker-environments/local-workspace-read.js");
    const backing = await readLocalWorkspacePath({
      cwd: params.root,
      worktreeId: params.worktreeId,
      assertCurrent: params.assertCurrent,
    });
    if (mapped && backing.worktreeId !== params.worktreeId) {
      return { path: null };
    }
    assertWorkspaceCurrent = backing.assertCurrent;
    readRoot = backing.root;
    readFileConflict = backing.readFileConflict;
    runtimeWorkspaceDir = backingRoot = readRoot;
    assertCurrent();
  }
  if (!mapped || !sandbox || !absolute) {
    const filePath =
      sandbox && params.filePath && absolute
        ? (resolvePreviousSandboxFilePath(sandbox, params.filePath, absolute) ?? params.filePath)
        : params.filePath;
    return { path: filePath, readRoot, readFileConflict, assertCurrent };
  }
  if (
    !params.root ||
    !isPathInside(params.root, mapped.hostPath) ||
    !runtimeWorkspaceDir ||
    !backingRoot
  ) {
    return { path: null };
  }
  try {
    const { prepareLocalWorkspaceFileRead } =
      await import("../../agents/sandbox/local-workspace-quiescence.js");
    assertCurrent();
    const assertBackingCurrent = await prepareLocalWorkspaceFileRead({
      workspaceDir: backingRoot,
      runtimeWorkspaceDir,
      containerRoot: sandbox.containerRoot,
      targets: [absolute],
      assertCurrent,
    });
    assertBackingCurrent();
    return {
      path: mapped.hostPath,
      readRoot,
      readFileConflict,
      assertCurrent: assertBackingCurrent,
    };
  } catch {
    params.assertReadCurrent();
    return { path: null };
  }
}

type SessionFileReadCandidate =
  | {
      root: string;
      path: string;
      absolutePath: string;
      outside: false;
      preparedRoot?: SandboxWorkspaceFileRoot;
    }
  | { absolutePath: string; outside: true };

export async function resolveSessionFileReadCandidate(
  boundary: SessionFileReadBoundary,
  filePath: string,
): Promise<SessionFileReadCandidate | "outside_session_boundary" | undefined> {
  if (!boundary.root) {
    return undefined;
  }
  const absolutePath = resolveToCwd(filePath, boundary.fileRoot ?? boundary.root);
  if (isPathInside(boundary.root, absolutePath)) {
    const preparedRoot = resolvePreparedSessionFileRoot(boundary);
    if (preparedRoot === null) {
      return undefined;
    }
    return {
      root: boundary.readRoot ?? boundary.root,
      preparedRoot,
      path: literalHomeRelativePath(path.relative(boundary.root, absolutePath)),
      absolutePath,
      outside: false,
    };
  }
  if (!(await boundary.authorizeHostRead?.())) {
    return "outside_session_boundary";
  }
  return { absolutePath, outside: true };
}

export async function openSessionFileReadCandidate(
  candidate: SessionFileReadCandidate,
): Promise<
  { root: string | WorkspaceRoot; path: string; absolutePath: string; outside: boolean } | undefined
> {
  if (!candidate.outside) {
    return { ...candidate, root: candidate.preparedRoot?.root ?? candidate.root };
  }
  const { absolutePath } = candidate;
  try {
    const { canonicalPath } = await resolveAbsolutePathForRead(absolutePath, {
      symlinks: "follow",
    });
    const root = await fsSafeRoot(path.dirname(canonicalPath), {
      hardlinks: "allow",
      symlinks: "reject",
      nonBlockingRead: true,
      maxBytes: WORKSPACE_PREVIEW_MAX_BYTES,
    });
    return { root, path: path.basename(canonicalPath), absolutePath: canonicalPath, outside: true };
  } catch {
    return undefined;
  }
}

export async function resolveSessionFileReadTarget(
  boundary: SessionFileReadBoundary,
  filePath: string,
) {
  const candidate = await resolveSessionFileReadCandidate(boundary, filePath);
  return candidate && candidate !== "outside_session_boundary"
    ? await openSessionFileReadCandidate(candidate)
    : candidate;
}
