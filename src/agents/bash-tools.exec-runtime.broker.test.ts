import { ok } from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runWithSpawnBroker, startGatewaySpawnBroker } from "../process/spawn-broker/context.js";
import { supportsSpawnBrokerCommandTransport } from "../process/spawn-broker/pipe.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { runExecFixture } from "./bash-tools.exec-fixture.test-support.js";
import type { runExecProcess } from "./bash-tools.exec-runtime.js";

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const { mockNodeBuiltinModule } = await import("openclaw/plugin-sdk/test-node-mocks");
  const tracked = { ...actual };
  vi.spyOn(tracked, "spawn");
  return mockNodeBuiltinModule(() => Promise.resolve(actual), { spawn: tracked.spawn });
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let home: string;

beforeEach(() => {
  home = tempDirs.make("openclaw-exec-broker-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("SHELL", "/bin/bash");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, "state"));
});

function exec(command: string, options: Partial<Parameters<typeof runExecProcess>[0]> = {}) {
  return runExecFixture({
    command,
    workdir: home,
    env: { HOME: home, PATH: "/usr/bin:/bin" },
    timeoutSec: 10,
    ...options,
  });
}
async function startBroker(resources: AsyncDisposableStack) {
  const broker = await startGatewaySpawnBroker({ onReady() {}, onStartupFailure: vi.fn() });
  ok(broker);
  resources.defer(() => broker.close());
  vi.mocked(spawn).mockClear();
  return broker;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetProcessRegistryForTests();
});

describe.skipIf(!supportsSpawnBrokerCommandTransport())("exec tool broker transport", () => {
  it.runIf(process.platform === "linux")(
    "keeps sandbox transport OOM priority through the broker and service anchor",
    async () => {
      await using resources = new AsyncDisposableStack();
      const broker = await startBroker(resources);
      const original = await fs.readFile(`/proc/${broker.pid}/oom_score_adj`, "utf8");
      for (const marker of ["", "openclaw"]) {
        vi.stubEnv("OPENCLAW_SERVICE_MARKER", marker);
        const run = await exec("read score", {
          sandbox: {
            containerName: "backend-launcher",
            workspaceDir: home,
            containerWorkdir: home,
            buildExecSpec: async () => ({
              argv: ["/bin/cat", "/proc/self/oom_score_adj"],
              env: {},
              stdinMode: "pipe-closed",
            }),
          },
        });
        expect((await run.promise).aggregated.trim()).toBe(original.trim());
      }
    },
  );

  it("keeps detached exec callbacks on the running Gateway broker", async () => {
    await using resources = new AsyncDisposableStack();
    vi.stubEnv("OPENCLAW_SERVICE_MARKER", "");
    const broker = await startBroker(resources);
    const brokerSpawn = vi.spyOn(broker, "spawn");
    let run: Awaited<ReturnType<typeof runExecProcess>> | undefined;
    resources.defer(async () => {
      run?.kill();
      await run?.promise;
    });
    const outcome = await runInDetachedAsyncContext(async () => {
      const command = "printf scheduled-exec-ok";
      run = await exec(command, { execCommand: command });
      return await run.promise;
    });
    expect(outcome).toMatchObject({
      status: "completed",
      exitCode: 0,
      aggregated: "scheduled-exec-ok",
    });
    expect(brokerSpawn).toHaveReturnedTimes(1);
    const child = brokerSpawn.mock.results[0]!.value;
    expect(child.pid).toBeGreaterThan(0);
    await child.waitForClose();
    expect(child.exitCode).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("releases the calling context while a yielded exec remains active", async ({ signal }) => {
    const result = await runNodeScript(
      [
        "--expose-gc",
        "--import",
        "./scripts/tsx.mjs",
        fileURLToPath(new URL("./bash-tools.exec-retention.test-support.ts", import.meta.url)),
      ],
      process.env,
      undefined,
      { signal, requireProcessTreeExit: process.platform !== "win32" },
    );
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("exec-retention-complete");
  }, 60_000);

  it("captures and validates shell startup state without forking the Gateway", async () => {
    await using resources = new AsyncDisposableStack();
    vi.stubEnv("OPENCLAW_EXEC_SHELL_SNAPSHOT", "1");
    await fs.writeFile(
      path.join(home, ".bashrc"),
      'printf "%s" "$PPID" > "$HOME/capture-parent"\noc_broker_fn() { printf snapshot-ok; }\n',
    );
    const broker = await startBroker(resources);
    const brokerSpawn = vi.spyOn(broker, "spawn");
    const scopeKey = `exec-broker:${home}`;
    resources.defer(
      getProcessSupervisor().acquireScopeCleanup(scopeKey, {
        processTree: "owned-only",
      }),
    );
    const outcome = await runWithSpawnBroker(broker, async () => {
      const run = await exec('oc_broker_fn; printf ":%s:%s" "$PWD" "$OPENCLAW_SHELL"', {
        env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" },
        scopeKey,
      });
      return await run.promise;
    });
    expect(outcome).toMatchObject({
      status: "completed",
      exitCode: 0,
      aggregated: `snapshot-ok:${home}:exec`,
    });
    expect(Number(await fs.readFile(path.join(home, "capture-parent"), "utf8"))).toBe(broker.pid);
    expect(brokerSpawn.mock.calls.filter(([command]) => command === "/bin/bash")).toHaveLength(2);
    expect(spawn).not.toHaveBeenCalled();
  });
});
