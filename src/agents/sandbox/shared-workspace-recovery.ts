import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Parser } from "tar/raw";
import { resolveStateDir } from "../../config/state-dir.js";
import {
  publishFileNoClobber,
  requireDirectorySync,
  sha256File,
  syncDirectory,
} from "../../infra/directory-durability.js";
import { root as openFsSafeRoot } from "../../infra/fs-safe.js";
import { isPathInside } from "../../infra/path-guards.js";
import { stripGatewayAllocatorEnv } from "../../process/child-env.js";
import { waitForBrokerChildCompletion } from "../../process/spawn-broker/child-completion.js";
import { spawnProcessToFile } from "../../process/spawn-to-file.js";
import {
  buildSandboxContainerEngineArgv,
  execContainer,
  type SandboxContainerEngine,
} from "./container-engine.js";
import { containerState } from "./container-inspect.js";
import { resolveSandboxRecoverableTmpfsMounts } from "./mount-plan.js";
import { isPathInsideContainerRoot } from "./path-utils.js";
import { createSharedWorkspaceProbeSignal } from "./shared-workspace-engine.js";
import type {
  SharedWorkspaceMigration,
  SharedWorkspaceRecoveryFile,
} from "./shared-workspace-migration.types.js";
import { startSharedWorkspaceRecoveryHelper } from "./shared-workspace-recovery-helper.js";

async function validateArchive(file: string, signal: AbortSignal): Promise<void> {
  const parser = new Parser({ strict: true });
  let terminator: number | undefined;
  for await (const chunk of createReadStream(file, { signal })) {
    signal.throwIfAborted();
    if (!Buffer.isBuffer(chunk)) {
      throw new Error("Sandbox recovery archive returned invalid input");
    }
    parser.push(chunk);
    for (let event = parser.next(); event; event = parser.next()) {
      if (event.type === "end") {
        terminator = parser.offset - 512;
        break;
      }
    }
    if (terminator !== undefined) {
      break;
    }
  }
  if (terminator === undefined) {
    throw new Error("Sandbox recovery archive has no complete tar terminator");
  }
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    if (size % 512 !== 0 || size - terminator < 1024) {
      throw new Error("Sandbox recovery archive has a truncated tar terminator");
    }
    const buffer = Buffer.alloc(64 * 1024);
    for (let position = terminator; position < size;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, size - position),
        position,
      );
      if (bytesRead === 0 || buffer.subarray(0, bytesRead).some((byte) => byte !== 0)) {
        throw new Error("Sandbox recovery archive has invalid trailing data");
      }
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
}

async function archive(
  engine: SandboxContainerEngine,
  args: string[],
  file: string,
  assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<SharedWorkspaceRecoveryFile> {
  const temporary = `${file}.${randomUUID()}.partial`;
  const [command, ...argv] = buildSandboxContainerEngineArgv(engine, args);
  const env = { ...(engine.baseEnv ?? process.env) };
  stripGatewayAllocatorEnv(env);
  const deadline = AbortSignal.timeout(10 * 60_000);
  const operationSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    operationSignal.throwIfAborted();
    assertCurrent();
    const spawned = await spawnProcessToFile(
      command!,
      argv,
      {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
      { path: temporary },
      (launch) => {
        operationSignal.throwIfAborted();
        assertCurrent();
        return launch();
      },
    );
    const completed = waitForBrokerChildCompletion(spawned.child);
    let detail = "";
    let stderrAttached = false;
    const drainStderr = () => {
      if (!spawned.child.stderr || stderrAttached) {
        return;
      }
      stderrAttached = true;
      spawned.child.stderr.on("data", (chunk: Buffer) => {
        detail += chunk.toString("utf8").slice(0, 8192 - detail.length);
      });
    };
    spawned.child.once("spawn", drainStderr);
    drainStderr();
    const cancel = () => {
      spawned.child.kill("SIGKILL");
    };
    operationSignal.addEventListener("abort", cancel, { once: true });
    if (operationSignal.aborted) {
      cancel();
    }
    let bytes: number;
    try {
      bytes = await spawned.output;
      await completed;
      operationSignal.throwIfAborted();
    } finally {
      operationSignal.removeEventListener("abort", cancel);
      spawned.child.removeListener("spawn", drainStderr);
    }
    if (spawned.child.exitCode !== 0) {
      throw new Error(
        `Sandbox recovery archive failed: ${detail.trim() || spawned.child.exitCode}`,
      );
    }
    await validateArchive(temporary, operationSignal);
    const handle = await fs.open(temporary, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    const { digest: sha256 } = await sha256File(temporary);
    assertCurrent();
    await publishFileNoClobber(temporary, file, {
      strategy: "link-or-copy",
      moveSource: true,
      durability: "fail-closed",
    });
    return { path: file, bytes, sha256 };
  } catch (cause) {
    try {
      await fs.rm(temporary, { force: true });
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], "Sandbox recovery archive and cleanup failed", {
        cause: cleanup,
      });
    }
    throw cause;
  }
}

/** Only the exact idle generation's lifecycle owner may enter this operation. */
export async function preserveSharedWorkspaceRuntime(params: {
  engine: SandboxContainerEngine;
  migration: SharedWorkspaceMigration;
  assertCurrent: () => void;
  signal?: AbortSignal;
  recovered: (migration: SharedWorkspaceMigration) => Promise<void>;
  remove: () => Promise<void>;
  resume: (migration: SharedWorkspaceMigration) => Promise<void>;
  cleanupHelper: (id: string) => Promise<void>;
}): Promise<void> {
  const { engine, assertCurrent } = params;
  let migration = params.migration;
  const inspect = () =>
    containerState(engine, migration.id, {
      strict: true,
      includePaused: true,
      signal: createSharedWorkspaceProbeSignal(params.signal),
    });
  let state = await inspect();
  assertCurrent();
  if (!state.exists) {
    if (migration.phase !== "recovered") {
      throw new Error("Legacy sandbox disappeared before recoverable work was captured");
    }
    for (const file of migration.files) {
      if (
        (await fs.stat(file.path)).size !== file.bytes ||
        (await sha256File(file.path)).digest !== file.sha256
      ) {
        throw new Error("Sandbox recovery artifact changed; migration remains incomplete");
      }
    }
    await params.remove();
    return;
  }
  if (migration.pausedByMigration) {
    migration = { ...migration, pausedByMigration: false };
    await params.resume(migration);
    state = await inspect();
    assertCurrent();
    if (!state.exists) {
      throw new Error("Legacy sandbox disappeared during recovery");
    }
  }
  if (state.paused) {
    throw new Error("Legacy sandbox is paused by another operation; retry after it settles");
  }
  if (!state.running && !state.readOnlyRoot) {
    throw new Error(
      "Legacy sandbox has a stopped writable root; start it on the original engine and retry recovery. Runtime retained.",
    );
  }
  // Failed removal can leave the runtime alive. Its old archive is not a
  // snapshot of work accumulated since then, so recapture the surviving ID.
  if (migration.phase === "recovered") {
    migration = { ...migration, phase: "pending", files: [], pausedByMigration: false };
    await params.recovered(migration);
  }
  let paused = false;
  let helperId: string | undefined;
  const cleanupHelper = async () => {
    if (helperId) {
      await params.cleanupHelper(helperId);
      helperId = undefined;
    }
  };
  let uncommittedAttempt: string | undefined;
  try {
    if (migration.phase !== "recovered") {
      const stateDir = resolveStateDir();
      const root = await openFsSafeRoot(stateDir, {
        mutationSymlinks: "reject",
        assertBeforeMutation: assertCurrent,
      });
      const relative = path.relative(
        isPathInside(stateDir, migration.recoveryDirectory) ? stateDir : root.rootReal,
        migration.recoveryDirectory,
      );
      const recoveryDirectory = path.join(root.rootReal, relative);
      let parent = "";
      for (const component of relative.split(path.sep)) {
        const next = path.join(parent, component);
        await root.mkdir(next, { private: true });
        requireDirectorySync(
          await syncDirectory(path.join(root.rootReal, parent)),
          "Sandbox recovery parent",
        );
        parent = next;
      }
      const attempt = path.join(recoveryDirectory, randomUUID());
      await root.mkdir(path.relative(root.rootReal, attempt));
      requireDirectorySync(
        await syncDirectory(recoveryDirectory),
        "Sandbox recovery attempt parent",
      );
      uncommittedAttempt = attempt;
      const files: SharedWorkspaceRecoveryFile[] = [];
      if (state.running) {
        helperId = await startSharedWorkspaceRecoveryHelper({
          engine,
          id: migration.id,
          key: migration.key,
          assertCurrent,
          signal: params.signal,
        });
        migration = { ...migration, pausedByMigration: true };
        await params.recovered(migration);
        paused = true;
        await execContainer(engine, ["pause", migration.id], {
          assertCurrent,
          signal: createSharedWorkspaceProbeSignal(params.signal),
        });
        const ephemeral = await resolveSandboxRecoverableTmpfsMounts({
          engine,
          containerName: helperId,
          mounts: state.mounts,
          mountInfoPath: "/proc/1/mountinfo",
          assertCurrent,
        });
        for (const [index, destination] of ephemeral.entries()) {
          files.push(
            await archive(
              engine,
              [
                "exec",
                "--user",
                "0",
                helperId,
                "/usr/bin/env",
                "-i",
                "PATH=/usr/bin:/bin",
                "LC_ALL=C",
                "/bin/tar",
                "--one-file-system",
                "--anchored",
                "--no-wildcards",
                ...state.mounts
                  .filter(
                    (mount) =>
                      mount.type !== "tmpfs" &&
                      isPathInsideContainerRoot(destination, mount.destination),
                  )
                  .map(
                    (mount) =>
                      `--exclude=${destination === "/" ? `.${mount.destination}` : mount.destination.slice(1)}`,
                  ),
                "-C",
                "/proc/1/root",
                "-cf",
                "-",
                "--",
                destination.slice(1) || ".",
              ],
              path.join(attempt, `tmpfs-${index}.tar`),
              assertCurrent,
              params.signal,
            ),
          );
        }
        if (!state.readOnlyRoot) {
          files.push(
            await archive(
              engine,
              [
                "exec",
                "--user",
                "0",
                helperId,
                "/usr/bin/env",
                "-i",
                "PATH=/usr/bin:/bin",
                "LC_ALL=C",
                "/bin/tar",
                "--one-file-system",
                "--anchored",
                "--no-wildcards",
                ...state.mounts.map((mount) => `--exclude=./${mount.destination.slice(1)}`),
                "-C",
                "/proc/1/root",
                "-cf",
                "-",
                "--",
                ".",
              ],
              path.join(attempt, "visible-rootfs.tar"),
              assertCurrent,
              params.signal,
            ),
          );
        }
      }
      files.push(
        await archive(
          engine,
          ["export", migration.id],
          path.join(attempt, "rootfs.tar"),
          assertCurrent,
          params.signal,
        ),
      );
      // Bind and volume contents remain with their original external owner.
      // The receipt preserves their actual locations; removal never uses -v.
      const mountsPath = path.join(attempt, "mounts.json");
      await fs.writeFile(
        mountsPath,
        JSON.stringify(
          { id: migration.id, running: state.running, mounts: state.mounts },
          null,
          2,
        ) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      const mounts = await fs.open(mountsPath, "r+");
      try {
        await mounts.sync();
      } finally {
        await mounts.close();
      }
      requireDirectorySync(await syncDirectory(attempt), "Sandbox recovery manifest directory");
      files.push({
        path: mountsPath,
        bytes: (await fs.stat(mountsPath)).size,
        sha256: (await sha256File(mountsPath)).digest,
      });
      migration = { ...migration, phase: "recovered", files };
      uncommittedAttempt = undefined;
      await params.recovered(migration);
    }
    await cleanupHelper();
    assertCurrent();
    await params.remove();
  } catch (cause) {
    if (uncommittedAttempt) {
      try {
        await fs.rm(uncommittedAttempt, { recursive: true, force: true });
      } catch (cleanup) {
        throw new AggregateError([cause, cleanup], "Sandbox recovery and cleanup failed", {
          cause: cleanup,
        });
      }
    }
    throw cause;
  } finally {
    try {
      await cleanupHelper();
    } finally {
      if (paused) {
        await params.resume({ ...migration, pausedByMigration: false });
      }
    }
  }
}
