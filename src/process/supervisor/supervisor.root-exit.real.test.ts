import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { runWithSpawnBroker } from "../spawn-broker/context.js";
import { useSpawnBrokerTestFixture } from "../spawn-broker/host.test-support.js";
import { supportsSpawnBrokerCommandTransport } from "../spawn-broker/pipe.js";
import { createProcessSupervisor } from "./supervisor.js";

const startBroker = useSpawnBrokerTestFixture(afterEach);

function stallHostUntilCommandsExit(directory: string) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const pause = (ms: number) => Atomics.wait(cell, 0, 0, ms);
  const countExits = () => readdirSync(directory).filter((name) => name.startsWith("exit-")).length;
  const startBy = performance.now() + 10_000;
  while (countExits() === 0 && performance.now() < startBy) {
    pause(10);
  }
  const stopAt = performance.now() + 700;
  let exits = countExits();
  let lastExitAt = performance.now();
  while (performance.now() < Math.min(stopAt, lastExitAt + 450)) {
    pause(10);
    const current = countExits();
    if (current !== exits) {
      exits = current;
      lastExitAt = performance.now();
    }
  }
  return exits;
}

it.skipIf(process.platform === "win32").each(process.platform === "linux" ? [true] : [false, true])(
  "completes after the root exits while a background child retains stdio (owned tree=%s)",
  async (ownedTree) => {
    vi.stubEnv("OPENCLAW_SERVICE_MARKER", "");
    const supervisor = createProcessSupervisor();
    if (ownedTree) {
      supervisor.acquireScopeCleanup("root-exit", { processTree: "required-all" });
    }
    const run = await supervisor.spawn({
      mode: "child",
      argv: ["sh", "-c", "sleep 30 & echo done"],
      scopeKey: "root-exit",
      executionIntent: "agent-tool",
      stdinMode: "pipe-closed",
    });
    const deadline = new AbortController();
    let extinct = false;
    void run.waitForExtinction!().then(() => (extinct = true));
    try {
      const result = await Promise.race([
        run.wait(),
        delay(2_000, "still running", { signal: deadline.signal }),
      ]);
      expect(result).toMatchObject({ exitCode: 0, stdout: "done\n", reason: "exit" });
      expect(extinct).toBe(false);
    } finally {
      deadline.abort();
      await supervisor.shutdown().finally(() => vi.unstubAllEnvs());
    }
  },
);

it.runIf(process.platform === "linux" && supportsSpawnBrokerCommandTransport())(
  "keeps the end of failed output when the host stalls as commands exit",
  async () => {
    vi.stubEnv("OPENCLAW_SERVICE_MARKER", "");
    const directory = mkdtempSync(path.join(tmpdir(), "openclaw-root-exit-"));
    const gate = path.join(directory, "go");
    const broker = await startBroker();
    const supervisor = createProcessSupervisor();
    const sizes = Array.from({ length: 32 }, (_, index) => 262_144 + index * 16_384);
    const spawnCommand = (bytes: number) =>
      supervisor.spawn({
        mode: "child",
        argv: [
          "sh",
          "-c",
          `while [ ! -e "$1" ]; do sleep 0.01; done; head -c ${bytes} /dev/zero | tr '\\0' x >&2; printf REASON >&2; : > "$2/exit-${bytes}"; exit 1`,
          "sh",
          gate,
          directory,
        ],
        scopeKey: `stalled-host-${bytes}`,
        executionIntent: "agent-tool",
        releaseOnRootExit: true,
        stdinMode: "pipe-closed",
      });
    try {
      expect(broker).toBeDefined();
      const runs = await Promise.all(
        sizes.map((bytes) => runWithSpawnBroker(broker!, () => spawnCommand(bytes))),
      );
      writeFileSync(gate, "");
      expect(stallHostUntilCommandsExit(directory)).toBeGreaterThan(0);
      const results = await Promise.all(runs.map((run) => run.wait()));
      expect(results.map((result) => result.exitCode)).toEqual(sizes.map(() => 1));
      expect(sizes.filter((_, index) => !results[index]!.stderr.endsWith("REASON"))).toEqual([]);
    } finally {
      await supervisor.shutdown();
      rmSync(directory, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  },
  30_000,
);
