import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../../config/state-dir.js";
import {
  publishFileNoClobber,
  requireDirectorySync,
  sha256File,
  syncDirectory,
} from "../../infra/directory-durability.js";
import { root as openFsSafeRoot } from "../../infra/fs-safe.js";
import { stripGatewayAllocatorEnv } from "../../process/child-env.js";
import { spawnProcessToFile } from "../../process/spawn-to-file.js";
import {
  buildSandboxContainerEngineArgv,
  execContainer,
  type SandboxContainerEngine,
} from "./container-engine.js";
import { containerState } from "./container-inspect.js";
import { resolveSandboxRecoverableTmpfsMounts } from "./mount-plan.js";
import type {
  SharedWorkspaceMigration,
  SharedWorkspaceRecoveryFile,
} from "./shared-workspace-migration.types.js";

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
  try {
    assertCurrent();
    const spawned = await spawnProcessToFile(
      command!,
      argv,
      {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)])
          : AbortSignal.timeout(10 * 60_000),
      },
      { path: temporary },
      (launch) => {
        assertCurrent();
        return launch();
      },
    );
    let detail = "";
    spawned.child.stderr?.on("data", (chunk: Buffer) => {
      if (detail.length < 8192) {
        detail += chunk.toString("utf8");
      }
    });
    const bytes = await spawned.output;
    if (spawned.child.exitCode !== 0) {
      throw new Error(
        `Sandbox recovery archive failed: ${detail.trim() || spawned.child.exitCode}`,
      );
    }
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
        cause,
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
}): Promise<void> {
  const { engine, assertCurrent } = params;
  let migration = params.migration;
  let state = await containerState(engine, migration.id, { strict: true, includePaused: true });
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
  if (state.paused && migration.pausedByMigration) {
    await execContainer(engine, ["unpause", migration.id], { assertCurrent });
    state = await containerState(engine, migration.id, { strict: true, includePaused: true });
    assertCurrent();
    if (!state.exists) {
      throw new Error("Legacy sandbox disappeared during recovery");
    }
  }
  if (state.paused) {
    throw new Error("Legacy sandbox is paused by another operation; retry after it settles");
  }
  // Failed removal can leave the runtime alive. Its old archive is not a
  // snapshot of work accumulated since then, so recapture the surviving ID.
  if (migration.phase === "recovered") {
    migration = { ...migration, phase: "pending", files: [], pausedByMigration: false };
    await params.recovered(migration);
  }
  let paused = false;
  let uncommittedAttempt: string | undefined;
  try {
    if (migration.phase !== "recovered") {
      const root = await openFsSafeRoot(resolveStateDir(), {
        mutationSymlinks: "reject",
        assertBeforeMutation: assertCurrent,
      });
      const relative = path.relative(root.rootReal, migration.recoveryDirectory);
      await root.mkdir(relative);
      const attempt = path.join(migration.recoveryDirectory, randomUUID());
      await root.mkdir(path.relative(root.rootReal, attempt));
      uncommittedAttempt = attempt;
      const files: SharedWorkspaceRecoveryFile[] = [];
      // Engine export excludes mounted files. At the admitted idle boundary,
      // capture live tmpfs contents through the container's own tar before pause.
      // docker cp can silently return the underlying empty mountpoint instead.
      if (state.running) {
        const ephemeral = await resolveSandboxRecoverableTmpfsMounts({
          engine,
          containerName: migration.id,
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
                "--env",
                "TAR_OPTIONS=",
                migration.id,
                "/usr/bin/env",
                "-i",
                "PATH=/usr/bin:/bin",
                "LC_ALL=C",
                "/bin/tar",
                "--one-file-system",
                "-C",
                "/",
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
        migration = { ...migration, pausedByMigration: true };
        await params.recovered(migration);
        await execContainer(engine, ["pause", migration.id], { assertCurrent });
        paused = true;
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
    assertCurrent();
    await params.remove();
  } catch (cause) {
    if (uncommittedAttempt) {
      try {
        await fs.rm(uncommittedAttempt, { recursive: true, force: true });
      } catch (cleanup) {
        throw new AggregateError([cause, cleanup], "Sandbox recovery and cleanup failed", {
          cause,
        });
      }
    }
    throw cause;
  } finally {
    if (paused) {
      const current = await containerState(engine, migration.id, {
        strict: true,
        includePaused: true,
      });
      if (current.exists && current.paused) {
        await execContainer(engine, ["unpause", migration.id], { assertCurrent });
        await params.recovered({ ...migration, pausedByMigration: false });
      }
    }
  }
}
