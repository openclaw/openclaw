import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as execSpawn from "../process/exec-spawn.js";
import { runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { createSpawnBrokerHost } from "../process/spawn-broker/host.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { runInstallCommand } from "./install-command.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
// Takes a moment to stop, as npm does.
const slowToStop = `trap "sleep 0.3; exit 0" TERM; : > "$0"; while :; do sleep 0.05; done`;

it.skipIf(process.platform === "win32")(
  "waits for a command stopped during spawn to end before returning",
  async () => {
    const started = path.join(tempDirs.make("openclaw-install-command-"), "started");
    const controller = new AbortController();
    const admit = createDeferred();
    const waitForCommandSpawn = execSpawn.waitForCommandSpawn;
    const admission = vi
      .spyOn(execSpawn, "waitForCommandSpawn")
      .mockImplementationOnce(async (...args) => {
        const startTime = await waitForCommandSpawn(...args);
        await admit.promise;
        return startTime;
      });
    try {
      const running = runInstallCommand(["/bin/sh", "-c", slowToStop, started], {
        signal: controller.signal,
        timeoutMs: 10_000,
      });
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5_000 });
      controller.abort();
      setImmediate(() => admit.resolve(undefined));
      const result = await running;
      expect(result.termination).toBe("signal");
      expect(result.pid).toBeTypeOf("number");
      expect(isPidAlive(result.pid!)).toBe(false);
    } finally {
      controller.abort();
      admit.resolve(undefined);
      admission.mockRestore();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "waits for a command stopped while the spawn broker starts it",
  async () => {
    const broker = createSpawnBrokerHost();
    onTestFinished(() => broker.close());
    await broker.ready();
    const controller = new AbortController();
    const running = runWithSpawnBroker(broker, () =>
      runInstallCommand([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
        signal: controller.signal,
        timeoutMs: 10_000,
      }),
    );
    controller.abort();
    const result = await running;
    expect(result.termination).toBe("signal");
    expect(result.pid).toBeTypeOf("number");
    expect(isPidAlive(result.pid!)).toBe(false);
  },
);
