import { chmodSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { setImmediate } from "node:timers/promises";
import { serialize } from "node:v8";
import { parentPort } from "node:worker_threads";
import { configureFsSafeNative, getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import type {
  WorkspaceFilesystemCommand,
  WorkspaceFilesystemReadCommand,
  WorkspaceFilesystemReadReply,
} from "../agents/workspace-filesystem.types.js";
import { hasErrnoCode } from "./errno.js";
import type {
  FsSafeBundledIdentityCommand,
  FsSafeCanonicalPathsCommand,
  FsSafeCopyRead,
  FsSafeCopyReply,
  FsSafeCopyWrite,
  FsSafeExecCommand,
  FsSafeStoreCommand,
  FsSafeProvisionCopy,
  FsSafeSessionMemoryCommand,
  FsSafeWorkspaceObservationCommand,
  ProvisionCopyDetails,
} from "./fs-safe-copy-worker-contract.js";
import { normalizeFsSafeNativeEnv } from "./fs-safe-env.js";
import type { SavedOutputRequest } from "./saved-output-files.js";
import type { ScratchTreeRequest } from "./scratch-cleanup-tree.js";
import { encodeNativeWorkerFailure } from "./worker-native-error.js";

async function cloneRefsDirectory(
  source: string,
  destination: string,
  options: { signal?: AbortSignal; assertCurrent: () => void },
  openRoot: typeof import("@openclaw/fs-safe/root").root,
): Promise<void> {
  const stats = await fs.lstat(source);
  if (!stats.isDirectory()) {
    throw new Error(`Worktree template is not a directory: ${source}`);
  }
  const entries = await fs.readdir(source, { withFileTypes: true });
  options.assertCurrent();
  await fs.mkdir(destination, { mode: 0o700 });
  const destinationRoot = await openRoot(destination);
  for (const entry of entries) {
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      await cloneRefsDirectory(sourcePath, destinationPath, options, openRoot);
    } else {
      options.assertCurrent();
      await destinationRoot.copyIn(entry.name, sourcePath, {
        clone: "always",
        overwrite: false,
        mkdir: false,
        durable: false,
        maxBytes: Infinity,
        preserveSourceMode: true,
        preserveMetadata: true,
        sourceSymlinks: "copy-link",
        sourceHardlinks: "allow",
        mutationSymlinks: "reject",
        signal: options.signal,
        assertBeforeMutation: options.assertCurrent,
      });
      options.assertCurrent();
      await setImmediate();
    }
  }
  options.assertCurrent();
  await fs.chmod(destination, stats.mode & 0o777);
}

function failure(error: unknown): FsSafeCopyReply {
  return {
    type: "failed",
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof FsSafeError ? { fsSafeCode: error.code, details: error.details } : {}),
    ...(error instanceof Error && error.cause !== undefined
      ? { cause: encodeNativeWorkerFailure(error.cause) }
      : {}),
    ...(error instanceof Error && "code" in error && typeof error.code === "string"
      ? { code: error.code }
      : {}),
  };
}

function readCloneWriteBytes(): number | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  try {
    const value = readFileSync("/proc/self/io", "utf8").match(/^write_bytes: (\d+)$/m)?.[1];
    return value === undefined ? undefined : Number(value);
  } catch {
    return undefined;
  }
}

function prepareOwnedDirectoryRemoval(directory: string): void {
  const stats = lstatSync(directory);
  if (!stats.isDirectory()) {
    return;
  }
  if ((stats.mode & 0o700) !== 0o700) {
    chmodSync(directory, (stats.mode & 0o7777) | 0o700);
  }
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      prepareOwnedDirectoryRemoval(path.join(directory, entry.name));
    }
  }
}

normalizeFsSafeNativeEnv();

if (parentPort) {
  const nativeConfig = getFsSafeNativeConfig();
  const { assertSandboxStateOwnerPathCurrent } =
    await import("../agents/sandbox/state-owner-path.js");
  const { assertWorkspaceFilesystemEvidence } = await import("../agents/workspace-state-guard.js");
  const { withWorkerFsSafeNativeMode } = await import("./worker-fs-safe.js");
  const { workerMutationAssertion } = await import("./worker-mutation-authority.js");
  const { serveWorkerTasks } = await import("./worker-task-server.js");
  configureFsSafeNative(nativeConfig);
  serveWorkerTasks<
    FsSafeCopyReply,
    | FsSafeCopyRead
    | FsSafeProvisionCopy
    | WorkspaceFilesystemCommand
    | WorkspaceFilesystemReadCommand
    | FsSafeStoreCommand
    | FsSafeBundledIdentityCommand
    | FsSafeExecCommand
    | FsSafeSessionMemoryCommand
    | FsSafeCanonicalPathsCommand
    | FsSafeWorkspaceObservationCommand
    | ScratchTreeRequest
    | SavedOutputRequest
  >(async (command, channel, control) => {
    let copyDetails: ProvisionCopyDetails | undefined;
    try {
      switch (command.type) {
        case "probe-workspace-file":
        case "search-workspace-text":
        case "inspect-workspace-directory": {
          const { observeWorkspacePath } = await import("./workspace-file-observation.js");
          return await control.runNativeSection(() =>
            withWorkerFsSafeNativeMode(command.nativeMode, () => observeWorkspacePath(command)),
          );
        }
        case "bundled-plugin-identity":
          return await control.runNativeSection(async () => {
            const { captureBundledPluginRuntimeIdentity } =
              await import("../plugins/plugin-runtime-artifact-fingerprint.js");
            return {
              type: "bundled-plugin-identity",
              identity: await withWorkerFsSafeNativeMode(command.nativeMode, () =>
                captureBundledPluginRuntimeIdentity(command.pluginId, command.rootDir),
              ),
            };
          });
        case "canonical-path-pair":
          return await control.runNativeSection(async () => {
            const { canonicalPathFromExistingAncestor } =
              await import("@openclaw/fs-safe/advanced");
            const [root, target] = command.paths;
            return {
              type: "canonical-path-pair",
              paths: await withWorkerFsSafeNativeMode(command.nativeMode, () =>
                Promise.all([
                  command.requireExistingRoot
                    ? fs.realpath(root)
                    : canonicalPathFromExistingAncestor(root),
                  canonicalPathFromExistingAncestor(target),
                ]),
              ),
            };
          });
        case "exec-scratch":
          return await control.runNativeSection(async () => {
            const { prepareExecScratchDirectory } = await import("./exec-scratch-filesystem.js");
            const directory = await withWorkerFsSafeNativeMode(command.nativeMode, () =>
              prepareExecScratchDirectory(command.workspaceDir, {
                preferredDir: command.preferredDir,
                stateDir: command.stateDir,
                allowMissingWorkspace: command.allowMissingWorkspace,
              }),
            );
            return { type: "exec-scratch", directory };
          });
        case "publish-session-memory-note": {
          const { writeSessionMemoryNote } = await import("./session-memory-note-filesystem.js");
          return await withWorkerFsSafeNativeMode(command.nativeMode, async () => ({
            type: "publish-session-memory-note",
            path: await writeSessionMemoryNote(command, control.throwIfCancelled),
          }));
        }
        case "scratch": {
          if (!channel) {
            throw new Error("Scratch cleanup requires its live host channel");
          }
          const { walkScratchTree } = await import("./scratch-cleanup-tree.js");
          let progress: import("./scratch-cleanup-tree.js").ScratchTreeResult;
          const checkpoint = workerMutationAssertion(
            command.decision,
            () => channel.notify(progress),
            control.throwIfCancelled,
          );
          return await control.runNativeSection(() =>
            walkScratchTree(command, control.throwIfCancelled, async (next) => {
              progress = next;
              checkpoint();
            }),
          );
        }
        case "saved-output": {
          const { runSavedOutputRequest } = await import("./saved-output-files.js");
          return await control.runNativeSection(() =>
            runSavedOutputRequest(command, control.throwIfCancelled),
          );
        }
        case "create-host-file-exclusive":
        case "publish-guarded-media-buffer": {
          if (!channel) {
            throw new Error("Guarded file publication requires its live host channel");
          }
          const assertCurrent = workerMutationAssertion(
            command.decision,
            () => channel.notify("authority"),
            control.throwIfCancelled,
          );
          return await control.runNativeSection(() =>
            withWorkerFsSafeNativeMode(command.nativeMode, async () => {
              if (command.type === "create-host-file-exclusive") {
                const { root } = await import("./fs-safe.js");
                const parent = await root(path.dirname(command.filePath));
                const name = path.basename(command.filePath);
                await parent.create(
                  process.platform === "win32" ? name : `./${name}`,
                  command.content,
                  {
                    atomic: true,
                    durable: false,
                    mkdir: false,
                    mode: command.mode,
                    assertBeforeMutation: assertCurrent,
                  },
                );
              } else {
                const { writeReadScopeMediaBuffer } = await import("../media/store.read-scope.js");
                await writeReadScopeMediaBuffer({
                  dir: command.dir,
                  id: command.id,
                  bytes: command.bytes,
                  assertCommitAllowed: assertCurrent,
                });
              }
              return { type: "written" as const };
            }),
          );
        }
        case "prune-store":
        case "remove-store-file":
          return await control.runNativeSection<FsSafeCopyReply>(() =>
            withWorkerFsSafeNativeMode(command.nativeMode, async () => {
              const { fileStore } = await import("@openclaw/fs-safe/store");
              const store = fileStore({ rootDir: command.rootDir, dirMode: 0o700, mode: 0o600 });
              if (command.type === "prune-store") {
                await store.pruneExpired(command.options);
              } else {
                await store.remove(command.relativePath);
              }
              return { type: "written" };
            }),
          );
        case "workspace-read":
          return await control.runNativeSection(async () => {
            const { executeWorkspaceFilesystemRead } =
              await import("../agents/workspace-file-read.js");
            return withWorkerFsSafeNativeMode(command.nativeMode, () =>
              executeWorkspaceFilesystemRead(command),
            );
          });
        case "workspace": {
          if (!channel) {
            throw new Error("Workspace filesystem requires its live host channel");
          }
          const assertCurrent = workerMutationAssertion(
            command.decision,
            () => channel.notify("authority"),
            control.throwIfCancelled,
          );
          return await control.runNativeSection(async () => {
            const { executeWorkspaceFilesystemOperation } =
              await import("../agents/workspace-filesystem.worker.js");
            return withWorkerFsSafeNativeMode(command.nativeMode, () =>
              executeWorkspaceFilesystemOperation(command, assertCurrent, control.signal),
            );
          });
        }
        case "refs-copy":
        case "provision": {
          copyDetails = {
            copier: "portable",
            batchCount: 0,
            sourceBytes: 0,
            spawnCount: 0,
            spawnMs: 0,
            childMs: 0,
            authorityChecks: 0,
            authorityMs: 0,
          };
          const details = copyDetails;
          if (!channel) {
            throw new Error("Worktree provisioning requires its live host channel");
          }
          const assertMutation = workerMutationAssertion(
            command.decision,
            () => channel.notify("authority"),
            control.throwIfCancelled,
          );
          return await control.runNativeSection<FsSafeCopyReply>(async () => {
            const assertCurrent = () => {
              const started = performance.now();
              details.authorityChecks++;
              try {
                for (const evidence of command.workspaceEvidence ?? []) {
                  assertWorkspaceFilesystemEvidence(evidence);
                }
                if (command.stateOwnerPath) {
                  assertSandboxStateOwnerPathCurrent(command.stateOwnerPath);
                }
                assertMutation();
              } finally {
                details.authorityMs += performance.now() - started;
              }
            };
            if (command.type === "refs-copy") {
              await withWorkerFsSafeNativeMode(command.nativeMode, async () => {
                const { root } = await import("@openclaw/fs-safe/root");
                await cloneRefsDirectory(
                  command.source,
                  command.destination,
                  { signal: control.signal, assertCurrent },
                  root,
                );
              });
              return { type: "written", workspaceEvidence: command.workspaceEvidence };
            }
            const { copyProvisionedPaths } =
              await import("../agents/worktrees/provisioned-copy.js");
            return {
              type: "provisioned",
              paths: await copyProvisionedPaths(
                command.source,
                command.destination,
                command.paths,
                {
                  copyDetails: details,
                  signal: control.signal,
                  assertCurrent,
                },
              ),
              copyDetails: details,
              workspaceEvidence: command.workspaceEvidence,
            };
          });
        }
        case "probe": {
          const { probeTreeClone } = await import("@openclaw/fs-safe/copy");
          return {
            type: "probe",
            backend: probeTreeClone(command.parent),
            nativeMode: getFsSafeNativeConfig().mode,
          };
        }
        case "acl": {
          const { inspectDarwinAcl } = await import("@openclaw/fs-safe/permissions");
          return { type: "acl", acl: inspectDarwinAcl(command.path) };
        }
        case "metadata": {
          const { readCloneFileMetadata } = await import("@openclaw/fs-safe/copy");
          return { type: "metadata", entries: await readCloneFileMetadata(command.paths) };
        }
        default:
          throw new Error("Unknown native worktree read operation");
      }
    } catch (error) {
      if (command.type === "workspace-read") {
        return {
          type: "workspace-read",
          results: command.filePaths.map((): WorkspaceFilesystemReadReply["results"][number] => ({
            ok: false,
            reason: error instanceof RangeError ? "validation" : "io",
            error: encodeNativeWorkerFailure(error),
            ...(error instanceof FsSafeError ? { fsCode: error.code, details: error.details } : {}),
          })),
        };
      }
      if (command.type === "workspace") {
        return { type: "workspace-failed", error: encodeNativeWorkerFailure(error) };
      }
      return { ...failure(error), ...(copyDetails ? { copyDetails } : {}) };
    }
  });
} else if (process.argv[2] === "--workspace-file-probe" && process.send) {
  const { serveWorkspaceFileProbes } = await import("./workspace-file-observation.js");
  serveWorkspaceFileProbes();
} else {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on("SIGTERM", abort);
  let reply: FsSafeCopyReply = { type: "written" };
  try {
    // SAFETY: This private process receives only the host's typed filesystem commands.
    const command = JSON.parse(await text(process.stdin)) as FsSafeCopyWrite;
    switch (command.type) {
      case "reclaim-plugin-captures": {
        const { reclaimPluginCaptureBatch } =
          await import("../plugins/plugin-source-capture-native-loads.js");
        reply = {
          type: "captures-reclaimed",
          ...(await reclaimPluginCaptureBatch(command.candidates)),
        };
        break;
      }
      case "remove":
        try {
          rmSync(command.destination, { recursive: true, force: true });
        } catch (error) {
          if (
            !hasErrnoCode(error, "EACCES") &&
            !hasErrnoCode(error, "EPERM") &&
            !hasErrnoCode(error, "ENOTEMPTY")
          ) {
            throw error;
          }
          prepareOwnedDirectoryRemoval(command.destination);
          rmSync(command.destination, { recursive: true, force: true });
        }
        break;
      case "create": {
        const { createCloneSource } = await import("@openclaw/fs-safe/copy");
        await createCloneSource(command.destination, { signal: controller.signal });
        break;
      }
      case "copy": {
        const { copyTree } = await import("@openclaw/fs-safe/copy");
        const before = readCloneWriteBytes();
        await copyTree(command.source, command.destination, {
          clone: "always",
          signal: controller.signal,
        });
        const after = readCloneWriteBytes();
        reply = {
          type: "written",
          cloneWriteBytes: before === undefined || after === undefined ? undefined : after - before,
        };
        break;
      }
      default:
        throw new Error("Unknown native worktree operation");
    }
  } catch (error) {
    reply = failure(error);
  } finally {
    process.off("SIGTERM", abort);
  }
  process.stdout.write(serialize(reply));
}
