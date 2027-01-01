import callbackFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { openRootFile, type RootFileOpenResult } from "../infra/boundary-file-read.js";
import { FsSafeError } from "../infra/fs-safe.js";
import { decodeUtf8Input } from "../infra/utf8-input.js";
import {
  createHostFileExclusive,
  prepareHostFileMutation,
  writeHostFile,
  type HostFileMutationPreparer,
} from "./host-file-write.js";
import { toRelativeSandboxPath } from "./path-policy.js";
import { type FileWriteGuard, withFileWriteGuard } from "./private-memory-write.js";
import { isPathBoundaryEscapeError, markHostRootEscape } from "./sandbox-paths.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";
import { mutateWorkspaceToolFile, prepareWorkspaceToolRoot } from "./workspace-file-ops.js";
import { resolveHostRootAsync } from "./workspace-write-scope.js";

const readFileDescriptor = promisify(callbackFs.readFile);
const closeFileDescriptor = promisify(callbackFs.close);

export type SandboxApplyPatchConfig = {
  root: string;
  bridge: SandboxFsBridge;
  workspaceMounts?: readonly { containerRoot: string; hostRoot: string }[];
};

export type ApplyPatchFileOptions = {
  signal?: AbortSignal;
  cwd: string;
  root?: string;
  sandbox?: SandboxApplyPatchConfig;
  workspaceOnly?: boolean;
  strictWorkspaceRoot?: boolean;
  prepareHostFileMutation?: HostFileMutationPreparer;
  fileWriteGuard?: FileWriteGuard;
};

type PatchCreateOutcome = "created" | "exists";

export type PatchFileOps = {
  readFile: (filePath: string) => Promise<string>;
  writeFile: (filePath: string, content: string) => Promise<void>;
  createFileExclusive: (
    filePath: string,
    content: string,
    sourcePath?: string,
  ) => Promise<PatchCreateOutcome>;
  remove: (filePath: string) => Promise<void>;
  mkdirp?: (dir: string) => Promise<void>;
};

export function patchTargetExistsError(display: string, operation: "add" | "move") {
  const hint =
    operation === "add"
      ? `Use "*** Update File: ${display}" to change it, or delete it earlier in the same patch.`
      : "Delete it earlier in the same patch to replace it.";
  return new Error(`Cannot create ${display}: the file already exists. ${hint}`);
}

export async function createPatchTarget(params: {
  target: { resolved: string; display: string };
  contents: string;
  ops: PatchFileOps;
  operation: "add" | "move";
  sourcePath?: string;
}) {
  const outcome = await params.ops.createFileExclusive(
    params.target.resolved,
    params.contents,
    params.sourcePath,
  );
  if (outcome === "exists") {
    throw patchTargetExistsError(params.target.display, params.operation);
  }
}

export async function resolvePatchFileOps(options: ApplyPatchFileOptions): Promise<PatchFileOps> {
  const operations = await createPatchFileOps(options);
  const guard = options.fileWriteGuard;
  if (!guard) {
    return operations;
  }
  return {
    ...withFileWriteGuard(operations, guard),
    createFileExclusive: async (filePath, content) => {
      await guard(filePath);
      return await operations.createFileExclusive(filePath, content);
    },
    remove: async (filePath) => {
      await guard(filePath);
      await operations.remove(filePath);
    },
  };
}

async function createPatchFileOps(options: ApplyPatchFileOptions): Promise<PatchFileOps> {
  if (options.sandbox) {
    const { root, bridge } = options.sandbox;
    return {
      readFile: async (filePath) => {
        const buf = await bridge.readFile({ filePath, cwd: root });
        options.signal?.throwIfAborted();
        return decodeUtf8Input(buf, `File ${filePath}`);
      },
      writeFile: async (filePath, content) => {
        options.signal?.throwIfAborted();
        await bridge.writeFile({ filePath, cwd: root, data: content, signal: options.signal });
      },
      createFileExclusive: async (filePath, content) => {
        if (!bridge.createFileExclusive) {
          throw new Error(
            "Sandbox filesystem bridge does not support atomic file creation; refusing to overwrite an existing path.",
          );
        }
        options.signal?.throwIfAborted();
        return await bridge.createFileExclusive({
          filePath,
          cwd: root,
          data: content,
          mkdir: true,
          signal: options.signal,
        });
      },
      remove: async (filePath) => {
        options.signal?.throwIfAborted();
        await bridge.remove({ filePath, cwd: root, force: false, signal: options.signal });
      },
    };
  }

  if (options.workspaceOnly === false) {
    return {
      readFile: async (filePath) => {
        const buffer = await fs.readFile(filePath);
        options.signal?.throwIfAborted();
        return decodeUtf8Input(buffer, `File ${filePath}`);
      },
      writeFile: async (filePath, content) => {
        await writeHostFile(filePath, content, options.signal, options.prepareHostFileMutation);
      },
      createFileExclusive: async (filePath, content, sourcePath) => {
        const executableBits = sourcePath ? (await fs.stat(sourcePath)).mode & 0o111 : undefined;
        try {
          await using effect = await prepareHostFileMutation(
            options.prepareHostFileMutation,
            options.signal,
          );
          await createHostFileExclusive(filePath, content, effect.assertCurrent, executableBits);
          return "created";
        } catch (error) {
          if (error instanceof FsSafeError && error.code === "already-exists") {
            return "exists";
          }
          throw error;
        }
      },
      remove: async (filePath) => {
        await using effect = await prepareHostFileMutation(
          options.prepareHostFileMutation,
          options.signal,
        );
        effect.assertCurrent();
        await fs.rm(filePath);
      },
      mkdirp: async (dir) => {
        await using effect = await prepareHostFileMutation(
          options.prepareHostFileMutation,
          options.signal,
        );
        effect.assertCurrent();
        await fs.mkdir(dir, { recursive: true });
      },
    };
  }

  const containmentRoot = options.root ?? options.cwd;
  const initialRoot = await prepareWorkspaceToolRoot(containmentRoot);
  const roots = new Map([[path.resolve(containmentRoot), initialRoot]]);
  const mutate = async (
    filePath: string,
    effect: Parameters<typeof mutateWorkspaceToolFile>[1]["effect"],
  ) => {
    const selectedRoot = await resolveHostRootAsync(
      containmentRoot,
      filePath,
      options.strictWorkspaceRoot,
    );
    const relativePath = toRelativeSandboxPath(selectedRoot, filePath);
    let root = roots.get(selectedRoot);
    if (!root) {
      root = await prepareWorkspaceToolRoot(selectedRoot);
      roots.set(selectedRoot, root);
    }
    await mutateWorkspaceToolFile(
      root,
      {
        workspace: containmentRoot,
        filePath,
        relativePath,
        strictWorkspaceRoot: options.strictWorkspaceRoot,
        boundary: "sandbox",
        effect,
      },
      options.prepareHostFileMutation,
      options.signal,
    );
  };
  const openFile = async (filePath: string) => {
    const selectedRoot = await resolveHostRootAsync(
      containmentRoot,
      filePath,
      options.strictWorkspaceRoot,
    );
    const opened = await openRootFile({
      absolutePath: filePath,
      rootPath: selectedRoot,
      boundaryLabel: "workspace root",
      symlinks: "follow-parents-within-root",
    });
    assertBoundaryRead(opened, filePath);
    return opened;
  };
  return {
    readFile: async (filePath) => {
      const opened = await openFile(filePath);
      try {
        options.signal?.throwIfAborted();
        const buffer = await readFileDescriptor(opened.fd);
        options.signal?.throwIfAborted();
        return decodeUtf8Input(buffer, `File ${filePath}`);
      } finally {
        await closeFileDescriptor(opened.fd);
      }
    },
    writeFile: async (filePath, content) => {
      await mutate(filePath, { type: "write", content }).catch(rethrowHostMutationError);
    },
    createFileExclusive: async (filePath, content, sourcePath) => {
      let executableBits: number | undefined;
      if (sourcePath) {
        const opened = await openFile(sourcePath);
        try {
          executableBits = opened.stat.mode & 0o111;
        } finally {
          await closeFileDescriptor(opened.fd);
        }
      }
      try {
        await mutate(filePath, { type: "create", content, executableBits });
        return "created";
      } catch (error) {
        if (error instanceof FsSafeError && error.code === "already-exists") {
          return "exists";
        }
        return rethrowHostMutationError(error);
      }
    },
    remove: async (filePath) => {
      await mutate(filePath, { type: "remove" }).catch(rethrowHostMutationError);
    },
  };
}

function rethrowHostMutationError(error: unknown): never {
  if (
    error instanceof FsSafeError &&
    (error.code === "outside-workspace" ||
      (error.code === "path-alias" &&
        error.cause instanceof Error &&
        /^(?:Path escapes|Path resolves outside|Symlink escapes) root \(/.test(
          error.cause.message,
        )))
  ) {
    markHostRootEscape(error);
  }
  throw error;
}

function assertBoundaryRead(
  opened: RootFileOpenResult,
  targetPath: string,
): asserts opened is Extract<RootFileOpenResult, { ok: true }> {
  if (opened.ok) {
    return;
  }
  const reason = opened.reason === "validation" ? "unsafe path" : "path not found";
  const error = new Error(`Failed boundary read for ${targetPath} (${reason})`) as Error & {
    code?: string;
  };
  const sourceCode =
    opened.error && typeof opened.error === "object" && "code" in opened.error
      ? opened.error.code
      : undefined;
  if (sourceCode === "ENOENT" || sourceCode === "ENOTDIR") {
    error.code = sourceCode;
  }
  if (
    opened.reason === "validation" &&
    ((opened.error instanceof FsSafeError && opened.error.code === "outside-workspace") ||
      isPathBoundaryEscapeError(opened.error, "workspace root"))
  ) {
    markHostRootEscape(error);
  }
  throw error;
}
