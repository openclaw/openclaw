import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";

export function snapshotStateDirEnv() {
  return captureEnv(["OPENCLAW_STATE_DIR"]);
}

export function restoreStateDirEnv(snapshot: ReturnType<typeof snapshotStateDirEnv>): void {
  snapshot.restore();
}

export function setStateDirEnv(stateDir: string): void {
  setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
}

export async function withStateDirEnv<T>(
  prefix: string,
  fn: (ctx: { tempRoot: string; stateDir: string }) => Promise<T>,
): Promise<T> {
  const snapshot = snapshotStateDirEnv();
  const { cleanupSessionStateForTest } = await import("../test-utils/session-state-cleanup.js");
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const requestedStateDir = path.join(tempRoot, "state");
  await fs.mkdir(requestedStateDir, { recursive: true });
  const stateDir = await fs.realpath(requestedStateDir);
  setStateDirEnv(stateDir);
  try {
    return await fn({ tempRoot, stateDir });
  } finally {
    await cleanupSessionStateForTest({ stateDir }).catch(() => undefined);
    restoreStateDirEnv(snapshot);
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}
