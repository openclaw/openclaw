import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, vi } from "vitest";
import { logGatewayReady } from "../gateway/server-startup-readiness.js";
import { createPreparedReadinessFixture } from "../gateway/server/readiness.test-support.js";
import { registerGatewayInstallationReplacementHandler } from "../gateway/stale-install.js";
import { VERSION } from "../version.js";
import { resolvePrefix, type Trial, type UpdateLock } from "./store.js";

export function trialFor(runId: string, phase: Trial["phase"]): Trial {
  return {
    v: 2,
    runId,
    phase,
    target: "releases/new/openclaw",
    previous: "releases/old/openclaw",
    version: VERSION,
    attempts: 1,
    createdAt: Date.now(),
  };
}

// These records model another process's custody, not a native handle held by this test.
export async function seedPreparationLock(
  input: Omit<UpdateLock, "startedAt"> & { startedAt?: number },
) {
  const file = path.join(resolvePrefix(), "releases", ".update.lock");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ startedAt: Date.now(), ...input }));
}

export async function seedDeadPreparationLock(runId: string) {
  const owner = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  await once(owner, "exit");
  expect(owner.pid).toBeTypeOf("number");
  await seedPreparationLock({ runId, pid: owner.pid!, deadlineMs: 60_000 });
}

export async function bootReady(): Promise<void> {
  const dispose = registerGatewayInstallationReplacementHandler(() => {});
  try {
    await logGatewayReady({
      getReadiness: createPreparedReadinessFixture(),
      log: { info: vi.fn() },
    });
  } finally {
    dispose();
  }
}
