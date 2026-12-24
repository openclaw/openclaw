import process from "node:process";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import * as execSpawn from "../process/exec-spawn.js";
import { runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { createSpawnBrokerHost } from "../process/spawn-broker/host.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { runInstallCommand } from "./install-command.js";

it.skipIf(process.platform === "win32")(
  "waits for a command stopped during spawn to end before returning",
  async () => {
    const controller = new AbortController();
    const spawned = createDeferred();
    const admit = createDeferred();
    const waitForCommandSpawn = execSpawn.waitForCommandSpawn;
    const admission = vi
      .spyOn(execSpawn, "waitForCommandSpawn")
      .mockImplementationOnce(async (...args) => {
        const startTime = await waitForCommandSpawn(...args);
        spawned.resolve(undefined);
        await admit.promise;
        return startTime;
      });
    try {
      const running = runInstallCommand([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
        signal: controller.signal,
        timeoutMs: 10_000,
      });
      if (process.platform === "linux") {
        await spawned.promise;
      }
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
