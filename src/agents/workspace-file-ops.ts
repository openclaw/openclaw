import path from "node:path";
import { resolvePathPrefix } from "@openclaw/fs-safe/advanced";
import { resolveRootPath } from "../infra/boundary-path.js";
import { resolveFilesystemPathPair } from "../infra/fs-safe-filesystem-worker.js";
import { FsSafeError } from "../infra/fs-safe.js";
import {
  type ShellWriteGuard,
  withRestrictedShellRemoval,
  withRestrictedShellWrite,
} from "../state/restricted-shell-write.js";
import { prepareHostFileMutation, type HostFileMutationPreparer } from "./host-file-write.js";
import { toRelativeWorkspacePath } from "./path-policy.js";
import { runWorkspaceFilesystemOperation } from "./workspace-filesystem.js";
import type { WorkspaceFilesystemMutation } from "./workspace-filesystem.types.js";
import {
  captureWorkspaceFilesystemEvidence,
  type WorkspaceFilesystemEvidence,
} from "./workspace-state-guard.js";
import { resolveHostRootAsync } from "./workspace-write-scope.js";

export async function prepareWorkspaceToolRoot(
  workspaceDir: string,
): Promise<WorkspaceFilesystemEvidence> {
  const evidence = await captureWorkspaceFilesystemEvidence(workspaceDir);
  if (!evidence.root[1]) {
    throw new FsSafeError("not-found", "root dir not found");
  }
  if (!evidence.root[1].isDirectory) {
    throw new FsSafeError("invalid-path", "root dir is not a directory");
  }
  return evidence;
}

export async function mutateWorkspaceToolFile(
  root: WorkspaceFilesystemEvidence,
  input: Omit<Extract<WorkspaceFilesystemMutation, { kind: "tool-file" }>, "kind" | "dir">,
  prepareMutation?: HostFileMutationPreparer,
  signal?: AbortSignal,
): Promise<void> {
  await using effect = await prepareHostFileMutation(prepareMutation, signal);
  const relativePath =
    input.effect.type === "write"
      ? await toCanonicalRelativeWorkspacePath(
          root.canonical,
          path.resolve(root.canonical, input.relativePath),
        )
      : input.relativePath;
  const run = (guard?: ShellWriteGuard) =>
    runWorkspaceFilesystemOperation(
      { kind: "tool-file", dir: root.workspaceDir, ...input, relativePath },
      {
        filesystem: [root],
        assertHost: () => {
          effect.assertCurrent();
          guard?.assertCurrent();
        },
        onPublished: guard?.onPublished,
      },
      undefined,
      signal,
    );
  const file = path.resolve(root.canonical, relativePath);
  if (
    input.effect.type === "write" ||
    (input.effect.type === "create" && input.effect.executableBits)
  ) {
    await withRestrictedShellWrite(file, input.effect.content, run, input.effect.type);
  } else if (input.effect.type === "remove") {
    await withRestrictedShellRemoval(file, run);
  } else {
    await run();
  }
}

export async function writeHostWorkspaceFile(
  root: string,
  getRoot: typeof prepareWorkspaceToolRoot,
  absolutePath: string,
  content: string,
  abortSignal?: AbortSignal,
  prepareMutation?: HostFileMutationPreparer,
  strictWorkspaceRoot?: boolean,
) {
  const selectedRoot = await resolveHostRootAsync(root, absolutePath, strictWorkspaceRoot);
  const relative = toRelativeWorkspacePath(selectedRoot, absolutePath);
  const rootHandle = await getRoot(selectedRoot).catch(async (error: unknown) => {
    if (!(error instanceof FsSafeError) || error.code !== "not-found") {
      throw error;
    }
    const { rootCanonicalPath } = await resolveRootPath({
      absolutePath: path.dirname(path.resolve(selectedRoot, relative)),
      rootPath: selectedRoot,
      boundaryLabel: "workspace root",
    });
    const { existingPath, unresolvedSegments } = await resolvePathPrefix(rootCanonicalPath);
    if (unresolvedSegments.length > 0) {
      const ancestorRoot = await prepareWorkspaceToolRoot(existingPath);
      await mutateWorkspaceToolFile(
        ancestorRoot,
        {
          workspace: root,
          filePath: absolutePath,
          relativePath: unresolvedSegments.join(path.sep),
          boundary: "workspace",
          effect: { type: "mkdir" },
        },
        prepareMutation,
        abortSignal,
      );
    }
    return await getRoot(selectedRoot);
  });
  await mutateWorkspaceToolFile(
    rootHandle,
    {
      workspace: root,
      filePath: absolutePath,
      relativePath: relative,
      strictWorkspaceRoot,
      boundary: "workspace",
      effect: { type: "write", content },
    },
    prepareMutation,
    abortSignal,
  );
}

export async function toCanonicalRelativeWorkspacePath(
  root: string,
  absolutePath: string,
): Promise<string> {
  const lexicalRelative = toRelativeWorkspacePath(root, absolutePath);
  const lexicalPath = path.resolve(root, lexicalRelative);
  const parentPath = path.dirname(lexicalPath);
  const [rootReal, canonicalParentPath] = await resolveFilesystemPathPair([root, parentPath], {
    requireExistingRoot: true,
  });
  const canonicalPath = path.join(canonicalParentPath, path.basename(lexicalPath));
  return toRelativeWorkspacePath(rootReal, canonicalPath);
}
