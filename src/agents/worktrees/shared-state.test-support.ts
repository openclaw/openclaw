import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import * as workerUrl from "../../infra/runtime-worker-url.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";

export const CALM_IO_PRELOAD_URL = new URL("./calm-io.test-support.mjs", import.meta.url);
const CALM_IO_PRELOAD_PATH = fileURLToPath(CALM_IO_PRELOAD_URL);

const WORKTREE_TABLES_SQL =
  "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'worktree%' OR name='state_leases')";

export function createSharedWorktreeStateFixture(prefix: string) {
  const realWorkerArgv = workerUrl.resolveRuntimeWorkerArgv;
  let sharedStateDir: string | undefined;
  let freshState = false;
  let workerSpy: { mockRestore(): void } | undefined;

  async function close(remove = false) {
    const dir = remove ? sharedStateDir : undefined;
    if (dir) {
      sharedStateDir = undefined;
    }
    let firstError: Error | undefined;
    try {
      await closeOpenClawStateDatabaseAsync();
    } catch (error) {
      firstError = error instanceof Error ? error : new Error(String(error));
    } finally {
      closeOpenClawStateDatabaseForTest();
    }
    if (dir) {
      try {
        await fs.rm(dir, { recursive: true, force: true });
      } catch (error) {
        firstError ??= error instanceof Error ? error : new Error(String(error));
      }
    }
    if (firstError !== undefined) {
      throw firstError;
    }
  }

  async function beforeEach(root: string) {
    freshState = false;
    const flag = process.versions.bun
      ? ["--preload", CALM_IO_PRELOAD_PATH]
      : ["--import", CALM_IO_PRELOAD_URL.href];
    workerSpy = vi.spyOn(workerUrl, "resolveRuntimeWorkerArgv").mockImplementation((url, exec) => {
      const argv = realWorkerArgv(url, exec);
      return /retired-worktree-cleanup\.worker\.[cm]?[jt]s$/.test(url.pathname)
        ? [...argv.slice(0, -1), ...flag, argv.at(-1)!]
        : argv;
    });
    return (sharedStateDir ??= await fs.mkdtemp(path.join(path.dirname(root), prefix)));
  }

  function useFresh(root: string) {
    freshState = true;
    return path.join(root, "state");
  }

  async function afterEach(env: NodeJS.ProcessEnv, failed: boolean) {
    workerSpy?.mockRestore();
    if (failed || freshState) {
      await close(failed);
      return;
    }
    if (!sharedStateDir) {
      return;
    }
    try {
      await fs.rm(path.join(sharedStateDir, "worktrees"), { recursive: true, force: true });
      if (fsSync.existsSync(path.join(sharedStateDir, "state", "openclaw.sqlite"))) {
        runOpenClawStateWriteTransaction(
          ({ db }) => {
            for (const { name } of db.prepare(WORKTREE_TABLES_SQL).all() as { name: string }[]) {
              db.exec(`DELETE FROM "${name}"`);
            }
          },
          { env },
        );
      }
    } catch (error) {
      await close(true).catch(() => {});
      throw error;
    }
  }

  return { beforeEach, afterEach, useFresh, close };
}
