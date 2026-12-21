import { setTimeout as waitRealMs } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { emitAgentEvent, resetAgentEventsForTest } from "../infra/agent-events.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { holdEmbeddedAttemptLocalModel } from "./embedded-agent-runner/run/attempt-local-model-hold.js";
import {
  attachModelProviderLocalService,
  ensureProviderLocalService,
  getManagedProviderLocalServiceDiagnosticsForTest,
} from "./provider-local-service.js";
import { withSpawnReadyHealthProbe } from "./provider-local-service.spawn-probe.test-support.js";
import { createProviderLocalServiceTestFixture } from "./provider-local-service.test-support.js";
import { hasManagedProviderLocalServices } from "./provider-runtime-lifecycle.js";

const power = vi.hoisted(() => ({
  source: "ac" as "ac" | "battery",
  listeners: new Set<(source: "ac" | "battery") => void>(),
}));

vi.mock("../infra/host-power.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/host-power.js")>()),
  getHostPowerSource: () => power.source,
  onHostPowerSourceChange: (listener: (source: "ac" | "battery") => void) => {
    power.listeners.add(listener);
    return () => power.listeners.delete(listener);
  },
}));

const MINUTE = 60_000;
const PROVIDER_ID = "local-unload";

function setUnloadAfter(pluggedIn: number, onBattery: number) {
  setRuntimeConfigSnapshot({
    models: { localModels: { unloadAfterMs: { pluggedIn, onBattery } } },
  });
}

function setPowerSource(source: "ac" | "battery") {
  power.source = source;
  for (const listener of power.listeners) {
    listener(source);
  }
}

async function expectRunningAfter(pid: number, ms: number) {
  vi.advanceTimersByTime(ms);
  await waitRealMs(75);
  expect(isPidAlive(pid)).toBe(true);
}

async function expectStoppedAfter(pid: number, ms: number) {
  vi.advanceTimersByTime(ms);
  await expect.poll(() => isPidAlive(pid), { timeout: 5_000 }).toBe(false);
  await expect.poll(() => hasManagedProviderLocalServices(), { timeout: 5_000 }).toBe(false);
}

describe("provider local service unload timer", () => {
  const fixture = createProviderLocalServiceTestFixture();
  afterEach(async () => {
    await fixture.cleanup();
    vi.useRealTimers();
    clearRuntimeConfigSnapshot();
    resetAgentEventsForTest();
    power.source = "ac";
    power.listeners.clear();
  });

  async function startService(idleStopMs?: number) {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const port = await fixture.claimPort();
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const service = {
      command: process.execPath,
      args: [
        "-e",
        `require("node:http").createServer((req,res)=>res.end("ok")).listen(${port},"127.0.0.1")`,
      ],
      healthUrl: `http://127.0.0.1:${port}/v1/models`,
      readyTimeoutMs: 5_000,
      idleStopMs,
    };
    const lease = await withSpawnReadyHealthProbe(() =>
      ensureProviderLocalService({ providerId: PROVIDER_ID, baseUrl, service }),
    );
    if (!lease) {
      throw new Error("Expected a local service lease");
    }
    const pid = getManagedProviderLocalServiceDiagnosticsForTest()[0]?.pid;
    if (!pid) {
      throw new Error("Expected a managed local service pid");
    }
    const model = attachModelProviderLocalService(
      { provider: PROVIDER_ID, id: "local-model", baseUrl },
      { ...service },
    );
    return { lease, pid, model };
  }

  it.each([
    ["plugged in", "ac", 2 * MINUTE],
    ["on battery", "battery", 5 * MINUTE],
  ] as const)("unloads after the %s time", async (_name, source, unloadAfterMs) => {
    setUnloadAfter(2 * MINUTE, 5 * MINUTE);
    power.source = source;
    const { lease, pid } = await startService();
    lease.release();
    await expectRunningAfter(pid, unloadAfterMs - 1_000);
    await expectStoppedAfter(pid, 1_000);
  });

  it("never unloads by default when plugged in, and counts idle time once on battery", async () => {
    const { lease, pid } = await startService();
    lease.release();
    await expectRunningAfter(pid, 9 * MINUTE);
    setPowerSource("battery");
    await expectStoppedAfter(pid, MINUTE);
  });

  it("prefers the provider's idleStopMs and ignores power changes for it", async () => {
    setUnloadAfter(0, MINUTE);
    const { lease, pid } = await startService(3 * MINUTE);
    lease.release();
    setPowerSource("battery");
    await expectRunningAfter(pid, 2 * MINUTE);
    await expectStoppedAfter(pid, MINUTE);
  });

  it("applies a provider idleStopMs edit to an idle server", async () => {
    setUnloadAfter(0, 0);
    const { lease, pid } = await startService();
    lease.release();
    await expectRunningAfter(pid, 5 * MINUTE);
    setRuntimeConfigSnapshot({
      models: {
        localModels: { unloadAfterMs: { pluggedIn: 0, onBattery: 0 } },
        providers: {
          [PROVIDER_ID]: {
            baseUrl: "",
            models: [],
            localService: { command: "", idleStopMs: MINUTE },
          },
        },
      },
    });
    await expectStoppedAfter(pid, MINUTE);
  });

  it("unloads promptly after waking when the wall-clock deadline passed during sleep", async () => {
    setUnloadAfter(MINUTE, MINUTE);
    const { lease, pid } = await startService();
    lease.release();
    // Date jumps without timers firing, as on Linux suspend; the next recheck notices.
    vi.setSystemTime(Date.now() + 10 * MINUTE);
    await expectStoppedAfter(pid, MINUTE);
  });

  it("holds the model for a whole reply and lets go while an approval is pending", async () => {
    setUnloadAfter(MINUTE, MINUTE);
    const { lease, pid, model } = await startService();
    const release = holdEmbeddedAttemptLocalModel({ model, runId: "run-1" });
    lease.release();
    await expectRunningAfter(pid, 5 * MINUTE);

    emitAgentEvent({
      runId: "run-1",
      stream: "lifecycle",
      data: { phase: "waiting-approval", approvalId: "a1" },
    });
    emitAgentEvent({
      runId: "run-1",
      stream: "lifecycle",
      data: { phase: "approval-resolved", approvalId: "a1" },
    });
    await expectRunningAfter(pid, 5 * MINUTE);

    release();
    await expectRunningAfter(pid, MINUTE - 1_000);
    await expectStoppedAfter(pid, 1_000);
  });
});
