import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import path from "node:path";
import type { WorktreeWorkerAuthority } from "../../agents/worktrees/types.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { root as openFsSafeRoot } from "../../infra/fs-safe.js";
import { WORKSPACE_GIT_TIMEOUT_MS } from "../../infra/git-exec.js";
import {
  captureWorkspaceGitInputRefusal,
  hasGitWorkerContext,
  requestGitWorkerEffect,
  requestWorkspaceGit,
  usesWorkspaceGitBroker,
} from "../../infra/git-worker-context.js";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import { ownedWorkerBytes } from "../../infra/worker-transfer-bytes.js";
import {
  createStagedInputPathMatcher,
  stagedInputDirectoriesFromEntries,
  isStagedInputPath,
  stagedInputPathDirectory,
} from "../../media/staged-inputs.js";
import { openCommandStdinFile } from "../../process/command-stdin-file.js";
import { runCommandWithTimeout, runExec } from "../../process/exec.js";
import { fitsBrokerSocketPath } from "../../process/spawn-broker/socket-directory.js";
import { WorkspaceResultLimitError } from "./workspace-inventory-limits.js";
import { sameEntry } from "./workspace-manifest-comparison.js";
import type {
  WorkspaceManifestValueInputs,
  WorkspaceManifestValueOutputs,
} from "./workspace-manifest-computation.js";
import {
  prepareWorkspaceTreeInput,
  prepareWorkspaceTemporaryDirectory,
  readWorkspaceNodes,
  runWorkspaceFilesystemComputation,
} from "./workspace-manifest-worker.js";
import {
  MAX_RECONCILIATION_FILE_BYTES,
  MAX_RECONCILIATION_PACK_BYTES,
  MAX_RECONCILIATION_TOTAL_BYTES,
  type WorkerWorkspaceManifestEntry,
  type WorkerWorkspaceReconciliationJournal,
} from "./workspace-manifest.js";
import { workspacePathAncestors } from "./workspace-path-ancestors.js";
import { buildCacheInputPaths } from "./workspace-path-exclusions.js";
import { assertWorkspaceMatchesManifest, localWorkspaceNode } from "./workspace-reconcile-core.js";
import {
  prepareNonDirectoryTargets,
  reconciliationDirectories,
  reconciliationEntries,
} from "./workspace-reconcile-derived-paths.js";
import {
  directoryContainsOnlyWorkspaceEntries,
  localPath,
  removeEmptyWorkspaceDirectory,
} from "./workspace-reconcile-fs.js";

async function withWorkspaceGitDirectory<T>(
  workspace: "patch" | "recovery" | "apply",
  run: (directory: string) => Promise<T>,
): Promise<T> {
  if (usesWorkspaceGitBroker()) {
    const directory = await requestGitWorkerEffect<"git.temporary-directory">({
      type: "git.temporary-directory",
      input: { workspace },
    });
    return await run(directory);
  }
  const prefix = workspace === "apply" ? "openclaw-no-git-" : `openclaw-workspace-${workspace}-`;
  const directory = await fs.mkdtemp(path.join(resolvePreferredOpenClawTmpDir(), prefix));
  try {
    return await run(directory);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

type WorkspaceRecoveryContext = {
  root: string;
  journal: WorkerWorkspaceReconciliationJournal;
  filteredBaseTree: boolean;
  excludeBuildCaches: boolean;
  isRetainedInput: ReturnType<typeof createStagedInputPathMatcher>;
  assertCurrent?: () => void;
};
function workspaceRecoveryConflict(entryPath: string): Error {
  return new Error(`Gateway workspace changed while cloud recovery was pending: ${entryPath}`);
}

async function applyWorkspacePatchWithBroker(params: {
  root: string;
  directory: string;
  args: string[];
  patch: Uint8Array;
  assertCurrent?: () => void;
}): Promise<void> {
  const refuseInput = captureWorkspaceGitInputRefusal();
  await using directory = fitsBrokerSocketPath(params.directory, "in")
    ? undefined
    : await fs.open(params.directory, fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY);
  const stdinSocket = path.join(
    directory ? `/proc/${process.pid}/fd/${directory.fd}` : params.directory,
    "in",
  );
  let input: Socket | undefined;
  let refusal: { cause: unknown } | undefined;
  const server = createServer((socket) => {
    if (input) {
      socket.destroy();
      return;
    }
    input = socket;
    socket.on("error", () => {});
    socket.once("data", () => {
      try {
        params.assertCurrent?.();
        socket.end(params.patch);
      } catch (cause) {
        refusal = { cause };
        try {
          refuseInput();
        } catch {
          socket.destroy();
        }
      }
    });
  });
  try {
    server.listen(stdinSocket);
    await once(server, "listening");
    await requestWorkspaceGit({
      kind: "command",
      cwd: params.root,
      args: params.args,
      gitDir: path.join(params.directory, ".git"),
      stdinSocket,
    });
  } catch (error) {
    throw refusal ? refusal.cause : error;
  } finally {
    input?.destroy();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
  if (refusal) {
    throw refusal.cause;
  }
}

async function requireGit(
  cwd: string,
  args: string[],
  input?: Uint8Array,
  env?: NodeJS.ProcessEnv,
  assertCurrent?: () => void,
): Promise<string> {
  if (usesWorkspaceGitBroker()) {
    const result = await requestWorkspaceGit({ kind: "command", cwd, args, input });
    return result.stdout;
  }
  const result = await runCommandWithTimeout(["git", "-C", cwd, ...args], {
    timeoutMs: resolveTimeoutMs("infra.workspace-git", WORKSPACE_GIT_TIMEOUT_MS),
    ...(input ? { input } : {}),
    ...(env ? { env } : {}),
    ...(assertCurrent ? { beforeInput: assertCurrent } : {}),
    maxOutputBytes: 1024 * 1024,
  });
  if (result.termination !== "exit" || result.code !== 0) {
    throw new Error((result.stderr || result.stdout || `git ${args[0]} failed`).trim());
  }
  return result.stdout.trim();
}

async function writeRawWorkspaceTree(params: {
  repositoryRoot: string;
  entries: readonly WorkerWorkspaceManifestEntry[];
  source: WorkspaceManifestValueInputs["workspace.manifest.tree-input"]["source"];
}): Promise<string> {
  const root = params.repositoryRoot;
  const ref = `refs/heads/openclaw-snapshot-${randomBytes(16).toString("hex")}`;
  const inputPath = path.join(root, ".git", "snapshot-input");
  let imported = false;
  try {
    await prepareWorkspaceTreeInput({ ...params, inputPath, ref });
    await using input = await openCommandStdinFile(inputPath);
    const args = ["fast-import", "--quiet"];
    const { stdout } = usesWorkspaceGitBroker()
      ? await requestWorkspaceGit({ kind: "import", cwd: root, args, file: input.stdinFile })
      : await runExec("git", ["-C", root, ...args], {
          stdinFile: input.stdinFile,
          timeoutMs: resolveTimeoutMs("infra.workspace-git", WORKSPACE_GIT_TIMEOUT_MS),
          maxBuffer: 1024 * 1024,
        });
    imported = true;
    return stdout.split(" ")[2]!.split("\t")[0]!;
  } finally {
    if (imported || !usesWorkspaceGitBroker()) {
      await fs.rm(inputPath, { force: true });
    }
  }
}

async function writeWorkspaceGitOutput(params: {
  root: string;
  args: string[];
  outputPath: string;
  maxBytes: number;
  limitError: string;
  input?: Uint8Array;
}) {
  if (usesWorkspaceGitBroker()) {
    const output = await requestWorkspaceGit({
      kind: "output",
      cwd: params.root,
      args: params.args,
      path: params.outputPath,
      maxBytes: params.maxBytes,
      input: params.input,
    });
    if (output.outputLimitExceeded) {
      throw new WorkspaceResultLimitError(params.limitError);
    }
    return;
  }
  const output = await fs.open(params.outputPath, "wx", 0o600);
  let bytes = 0;
  let limitExceeded = false;
  try {
    const result = await runCommandWithTimeout(["git", "-C", params.root, ...params.args], {
      input: params.input,
      timeoutMs: resolveTimeoutMs("infra.workspace-git", WORKSPACE_GIT_TIMEOUT_MS),
      killProcessTree: true,
      outputCapture: { stdout: "discard", stderr: "head" },
      maxOutputBytes: { stdout: params.maxBytes, stderr: 1024 * 1024 },
      terminateOnOutputLimit: true,
      onOutputChunk: (chunk, stream) => {
        if (stream !== "stdout") {
          return true;
        }
        if (bytes + chunk.byteLength > params.maxBytes) {
          limitExceeded = true;
          return false;
        }
        let offset = 0;
        while (offset < chunk.byteLength) {
          const written = fsSync.writeSync(output.fd, chunk, offset, chunk.byteLength - offset);
          if (written === 0) {
            throw new Error("Cloud workspace Git output write made no progress");
          }
          offset += written;
        }
        bytes += chunk.byteLength;
        return true;
      },
    });
    if (limitExceeded) {
      throw new WorkspaceResultLimitError(params.limitError);
    }
    if (result.termination !== "exit" || result.code !== 0) {
      throw new Error(result.stderr.trim() || `git ${params.args[0]} failed`);
    }
  } finally {
    await output.close();
  }
}

async function writeWorkspacePatch(root: string, baseTree: string, currentTree: string) {
  const outputPath = path.join(root, ".git", "workspace.patch");
  await writeWorkspaceGitOutput({
    root,
    args: [
      "diff-tree",
      "-r",
      "-p",
      "--binary",
      "--full-index",
      "--no-renames",
      baseTree,
      currentTree,
      "--",
    ],
    outputPath,
    maxBytes: MAX_RECONCILIATION_TOTAL_BYTES,
    limitError: "Cloud workspace patch exceeds its byte limit",
  });
  return outputPath;
}

async function readWorkspacePatch(root: string, baseTree: string, currentTree: string) {
  return ownedWorkerBytes(
    await fs.readFile(await writeWorkspacePatch(root, baseTree, currentTree)),
  );
}

export async function createWorkspacePatch(params: {
  root: string;
  stagingRoot: string;
  baseEntries: WorkerWorkspaceManifestEntry[];
  appliedEntries: WorkerWorkspaceManifestEntry[];
  publicationCopy?: boolean;
}): Promise<WorkspaceManifestValueOutputs["workspace.reconcile.patch"]> {
  return await withWorkspaceGitDirectory("patch", async (temporary) => {
    await requireGit(temporary, ["init", "--quiet", "--object-format=sha1"]);
    let bytes = 0;
    for (const entry of params.baseEntries) {
      if (entry.type === "file") {
        if (entry.size > MAX_RECONCILIATION_FILE_BYTES) {
          throw new WorkspaceResultLimitError(
            `Cloud workspace rollback file is too large: ${entry.path}`,
          );
        }
      }
      bytes += entry.type === "file" ? entry.size : Buffer.byteLength(entry.target);
      if (bytes > MAX_RECONCILIATION_TOTAL_BYTES) {
        throw new WorkspaceResultLimitError("Cloud workspace rollback exceeds its byte limit");
      }
    }
    const baseTree = await writeRawWorkspaceTree({
      repositoryRoot: temporary,
      entries: params.baseEntries,
      source: { root: params.root },
    });
    const packPath = path.join(temporary, "base.pack");
    await writeWorkspaceGitOutput({
      root: temporary,
      args: ["pack-objects", "--stdout", "--revs"],
      input: Buffer.from(`${baseTree}\n`),
      outputPath: packPath,
      maxBytes: MAX_RECONCILIATION_PACK_BYTES,
      limitError: "Cloud workspace recovery snapshot exceeds its byte limit",
    });
    let patch = new Uint8Array();
    if (params.baseEntries.length > 0 || params.appliedEntries.length > 0) {
      const appliedTree = await writeRawWorkspaceTree({
        repositoryRoot: temporary,
        entries: params.appliedEntries,
        source: { root: params.stagingRoot },
      });
      patch = await readWorkspacePatch(temporary, baseTree, appliedTree);
    }
    const basePack = ownedWorkerBytes(await fs.readFile(packPath));
    return {
      baseTree,
      basePack,
      publicationPack: params.publicationCopy ? basePack : undefined,
      basePackSha256: createHash("sha256").update(basePack).digest("hex"),
      patch,
    };
  });
}

export async function applyWorkspacePatch(params: {
  root: string;
  patch: Uint8Array;
  assertCurrent?: () => void;
}): Promise<void> {
  if (params.patch.byteLength === 0) {
    return;
  }
  await withWorkspaceGitDirectory("apply", async (temporary) => {
    const args = [
      "-c",
      "core.autocrlf=false",
      "apply",
      "--no-index",
      "--binary",
      "--whitespace=nowarn",
    ];
    if (usesWorkspaceGitBroker()) {
      await applyWorkspacePatchWithBroker({ ...params, directory: temporary, args });
      return;
    }
    await requireGit(
      params.root,
      args,
      params.patch,
      { GIT_DIR: path.join(temporary, ".git"), LC_ALL: "C" },
      params.assertCurrent,
    );
  });
}

function validateJournalSnapshot(journal: WorkerWorkspaceReconciliationJournal): void {
  if (
    journal.basePack.byteLength > MAX_RECONCILIATION_PACK_BYTES ||
    !/^[a-f0-9]{40}$/u.test(journal.baseTree) ||
    createHash("sha256").update(journal.basePack).digest("hex") !== journal.basePackSha256
  ) {
    throw new Error("Cloud workspace reconciliation recovery snapshot is invalid");
  }
}

async function createWorkspaceRecoveryPatch(
  params: WorkspaceRecoveryContext,
): Promise<{ patch: Uint8Array; cutOffAdditions: string[] }> {
  return await withWorkspaceGitDirectory("recovery", async (temporary) => {
    await requireGit(temporary, ["init", "--quiet", "--object-format=sha1"]);
    await requireGit(temporary, ["index-pack", "--stdin"], params.journal.basePack);
    await requireGit(temporary, ["cat-file", "-e", `${params.journal.baseTree}^{tree}`]);
    const baseEntries = params.journal.baseEntries;
    const appliedEntries = params.journal.appliedEntries;
    const baseByPath = new Map(baseEntries.map((entry) => [entry.path, entry]));
    const appliedByPath = new Map(appliedEntries.map((entry) => [entry.path, entry]));
    const paths = new Set([...baseByPath.keys(), ...appliedByPath.keys()]);
    const directories = new Set<string>();
    for (const entryPath of paths) {
      for (const ancestor of workspacePathAncestors(entryPath)) {
        directories.add(ancestor);
      }
    }
    const actualEntries: WorkerWorkspaceManifestEntry[] = [];
    const cutOffAdditions: string[] = [];
    const actualNodes = await readWorkspaceNodes(params.root, [...paths]);
    for (const entryPath of [...paths].toSorted()) {
      const actual = actualNodes.get(entryPath);
      if (!actual) {
        // Git may have removed this file mid-apply, or someone deleted it since. #108398 refused
        // both to protect the deletion. Restore instead: a returned file is easy to delete again,
        // while a refused undo leaves the chat stuck.
        continue;
      }
      const baseEntry = baseByPath.get(entryPath);
      const appliedEntry = appliedByPath.get(entryPath);
      if (baseEntry && sameEntry(actual, baseEntry)) {
        actualEntries.push(baseEntry);
        continue;
      }
      if (appliedEntry && sameEntry(actual, appliedEntry)) {
        actualEntries.push(appliedEntry);
        continue;
      }
      if (
        !baseEntry &&
        appliedEntry?.type === "file" &&
        actual.type === "file" &&
        actual.size < appliedEntry.size
      ) {
        cutOffAdditions.push(entryPath);
        continue;
      }
      const isJournalDirectory =
        actual.type === "directory" &&
        ((directories.has(entryPath) &&
          (await directoryContainsOnlyWorkspaceEntries(
            params.root,
            entryPath,
            params.isRetainedInput,
            { paths, directories },
            params.excludeBuildCaches,
          ))) ||
          (await directoryContainsOnlyWorkspaceEntries(
            params.root,
            entryPath,
            params.isRetainedInput,
            undefined,
            params.excludeBuildCaches,
          )));
      if (!isJournalDirectory) {
        throw workspaceRecoveryConflict(entryPath);
      }
    }
    const actualTree = await writeRawWorkspaceTree({
      repositoryRoot: temporary,
      entries: actualEntries,
      source: { root: params.root },
    });
    const recoveryBaseTree = params.filteredBaseTree
      ? await writeRawWorkspaceTree({
          repositoryRoot: temporary,
          entries: baseEntries,
          source: { root: temporary, tree: params.journal.baseTree },
        })
      : params.journal.baseTree;
    return {
      patch: await readWorkspacePatch(temporary, actualTree, recoveryBaseTree),
      cutOffAdditions,
    };
  });
}

async function assertWorkspaceRecoveryBase(params: WorkspaceRecoveryContext): Promise<void> {
  const baseEntries = params.journal.baseEntries;
  const appliedEntries = params.journal.appliedEntries;
  await assertWorkspaceMatchesManifest({
    root: params.root,
    entries: baseEntries,
  });
  const baseDirectoryPaths = new Set(params.journal.baseDirectories ?? []);
  const appliedDirectoryPaths = new Set(params.journal.appliedDirectories ?? []);
  for (const entryPath of baseDirectoryPaths) {
    const node = await localWorkspaceNode(params.root, entryPath);
    if (node?.type !== "directory") {
      throw workspaceRecoveryConflict(entryPath);
    }
  }
  const basePaths = new Set(baseEntries.map((entry) => entry.path));
  const baseDirectories = new Set<string>();
  for (const entryPath of basePaths) {
    for (const ancestor of workspacePathAncestors(entryPath)) {
      baseDirectories.add(ancestor);
    }
  }
  for (const entry of appliedEntries) {
    if (basePaths.has(entry.path)) {
      continue;
    }
    const existing = await fs.lstat(localPath(params.root, entry.path)).catch(() => undefined);
    if (
      existing?.isDirectory() &&
      !existing.isSymbolicLink() &&
      baseDirectories.has(entry.path) &&
      (await directoryContainsOnlyWorkspaceEntries(
        params.root,
        entry.path,
        params.isRetainedInput,
        { paths: basePaths, directories: baseDirectories },
        params.excludeBuildCaches,
      ))
    ) {
      continue;
    }
    if (existing) {
      throw workspaceRecoveryConflict(entry.path);
    }
  }
  for (const entryPath of appliedDirectoryPaths) {
    if (baseDirectoryPaths.has(entryPath) || basePaths.has(entryPath)) {
      continue;
    }
    const node = await localWorkspaceNode(params.root, entryPath);
    if (
      node &&
      !(
        node.type === "directory" &&
        (await directoryContainsOnlyWorkspaceEntries(
          params.root,
          entryPath,
          params.isRetainedInput,
          undefined,
          params.excludeBuildCaches,
        ))
      )
    ) {
      throw workspaceRecoveryConflict(entryPath);
    }
  }
}

async function assertWorkspaceRecoveryDirectoriesRecoverable(
  params: WorkspaceRecoveryContext,
): Promise<void> {
  const baseDirectories = new Set(params.journal.baseDirectories ?? []);
  const appliedDirectories = new Set(params.journal.appliedDirectories ?? []);
  const baseEntries = new Map(params.journal.baseEntries.map((entry) => [entry.path, entry]));
  const appliedEntries = new Map(params.journal.appliedEntries.map((entry) => [entry.path, entry]));
  const appliedEntryPaths = new Set(appliedEntries.keys());
  const directoryPaths = new Set([...baseDirectories, ...appliedDirectories]);
  for (const entryPath of directoryPaths) {
    const local = await localWorkspaceNode(params.root, entryPath);
    if (local?.type === "directory") {
      if (
        baseEntries.has(entryPath) &&
        appliedDirectories.has(entryPath) &&
        !(await directoryContainsOnlyWorkspaceEntries(
          params.root,
          entryPath,
          params.isRetainedInput,
          { paths: appliedEntryPaths, directories: appliedDirectories },
          params.excludeBuildCaches,
        ))
      ) {
        throw workspaceRecoveryConflict(entryPath);
      }
      continue;
    }
    if (!local) {
      if (baseDirectories.has(entryPath) && appliedDirectories.has(entryPath)) {
        throw workspaceRecoveryConflict(entryPath);
      }
      continue;
    }
    const baseEntry = baseEntries.get(entryPath);
    const appliedEntry = appliedEntries.get(entryPath);
    if (
      (baseEntry && sameEntry(local, baseEntry)) ||
      (appliedEntry && sameEntry(local, appliedEntry))
    ) {
      continue;
    }
    throw workspaceRecoveryConflict(entryPath);
  }
}

async function restoreWorkspaceJournalDirectories(params: WorkspaceRecoveryContext): Promise<void> {
  const workspaceRoot = await openFsSafeRoot(params.root, {
    mode: 0o700,
    assertBeforeMutation: params.assertCurrent,
  });
  const baseDirectories = params.journal.baseDirectories ?? [];
  const appliedDirectories = new Set(params.journal.appliedDirectories ?? []);
  for (const entryPath of baseDirectories.toSorted()) {
    await workspaceRoot.mkdir(entryPath);
  }
  const baseDirectoryPaths = new Set(baseDirectories);
  const baseEntryPaths = new Set(params.journal.baseEntries.map((entry) => entry.path));
  for (const entryPath of [...appliedDirectories].toSorted((left, right) =>
    right.localeCompare(left),
  )) {
    if (baseDirectoryPaths.has(entryPath) || baseEntryPaths.has(entryPath)) {
      continue;
    }
    await removeEmptyWorkspaceDirectory(workspaceRoot, entryPath);
  }
}

export async function recoverWorkerWorkspaceReconciliation(params: {
  root: string;
  journal: WorkerWorkspaceReconciliationJournal;
  buildCacheInputs?: string[];
  assertCurrent?: () => void;
  workerAuthority?: WorktreeWorkerAuthority;
}): Promise<void> {
  if (params.journal.appliedManifestRef) {
    throw new Error("Cloud workspace result is already applied and awaits fence acceptance");
  }
  if (!hasGitWorkerContext()) {
    const temporary = await prepareWorkspaceTemporaryDirectory(
      "openclaw-workspace-recovery-input-",
    );
    try {
      const basePackPath = path.join(temporary, "base.pack");
      const { basePack, ...journal } = params.journal;
      await fs.writeFile(basePackPath, basePack);
      return await runWorkspaceFilesystemComputation(
        {
          type: "workspace.reconcile.recover",
          input: {
            root: params.root,
            journal,
            basePackPath,
            buildCacheInputs: params.buildCacheInputs,
          },
        },
        params,
      );
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
    }
  }
  const root = await fs.realpath(params.root);
  validateJournalSnapshot(params.journal);
  const matchesLiveInput = createStagedInputPathMatcher(await openFsSafeRoot(root));
  const retained = buildCacheInputPaths(params.buildCacheInputs);
  const journalEntries = [...params.journal.baseEntries, ...params.journal.appliedEntries];
  const stagedInputDirectories = stagedInputDirectoriesFromEntries(journalEntries);
  const journalPaths = [
    ...journalEntries.map((entry) => entry.path),
    ...(params.journal.baseDirectories ?? []),
    ...(params.journal.appliedDirectories ?? []),
  ];
  for (const entryPath of journalPaths) {
    const directory = stagedInputPathDirectory(entryPath);
    if (
      directory &&
      !stagedInputDirectories.has(directory) &&
      (await matchesLiveInput(entryPath))
    ) {
      stagedInputDirectories.add(directory);
    }
  }
  const journal = {
    ...params.journal,
    baseEntries: reconciliationEntries(
      params.journal.baseEntries,
      stagedInputDirectories,
      params.buildCacheInputs,
    ),
    appliedEntries: reconciliationEntries(
      params.journal.appliedEntries,
      stagedInputDirectories,
      params.buildCacheInputs,
    ),
    baseDirectories: reconciliationDirectories(
      params.journal.baseDirectories,
      stagedInputDirectories,
      params.buildCacheInputs,
    ),
    appliedDirectories: reconciliationDirectories(
      params.journal.appliedDirectories,
      stagedInputDirectories,
      params.buildCacheInputs,
    ),
  };
  const isRetainedInput = async (relative: string) =>
    retained.has(relative) ||
    isStagedInputPath(relative, stagedInputDirectories) ||
    (await matchesLiveInput(relative));
  const recovery = {
    root,
    journal,
    isRetainedInput,
    filteredBaseTree: journal.baseEntries.length !== params.journal.baseEntries.length,
    excludeBuildCaches: params.buildCacheInputs !== undefined,
    assertCurrent: params.assertCurrent,
  };
  try {
    await assertWorkspaceRecoveryBase(recovery);
    return;
  } catch {}
  await assertWorkspaceRecoveryDirectoriesRecoverable(recovery);
  const { patch: recoveryPatch, cutOffAdditions } = await createWorkspaceRecoveryPatch(recovery);
  await prepareNonDirectoryTargets(
    root,
    journal.baseEntries,
    isRetainedInput,
    params.assertCurrent,
    params.buildCacheInputs !== undefined,
  );
  await applyWorkspacePatch({ root, patch: recoveryPatch, assertCurrent: params.assertCurrent });
  if (cutOffAdditions.length > 0) {
    const workspaceRoot = await openFsSafeRoot(root, {
      assertBeforeMutation: params.assertCurrent,
    });
    const baseDirectories = new Set(journal.baseDirectories ?? []);
    for (const entry of journal.baseEntries) {
      for (const ancestor of workspacePathAncestors(entry.path)) {
        baseDirectories.add(ancestor);
      }
    }
    for (const entryPath of cutOffAdditions) {
      const addedAncestor = [...workspacePathAncestors(entryPath)].find(
        (ancestor) => !baseDirectories.has(ancestor),
      );
      const backupDirectory = path.posix.dirname(addedAncestor ?? entryPath);
      const backupName = `${path.posix.basename(entryPath)}.openclaw-cut-off-${Date.now()}`;
      await workspaceRoot.move(
        entryPath,
        backupDirectory === "." ? backupName : `${backupDirectory}/${backupName}`,
        { overwrite: false },
      );
    }
  }
  await restoreWorkspaceJournalDirectories(recovery);
  await assertWorkspaceRecoveryBase(recovery);
}
