import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { emitTrustedDiagnosticEvent } from "../../infra/diagnostic-events.js";
import { flushDiagnosticsTimeline } from "../../infra/diagnostics-timeline.js";
import { unstubEnvsAndRestoreMocks } from "../../test-utils/mock-cleanup.js";
import { runLoopFixture as fixture } from "./run-loop-mocks.test-support.js";
import { createLifecycleGate } from "./run-loop.test-support.js";

const cleanupOwner = await import("./run-loop-cleanup.js");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(unstubEnvsAndRestoreMocks);

it("records a fence for a CLI update restart without an explicit run ID", async () => {
  fixture.consumeGatewayRestartIntentPayload.mockResolvedValueOnce({
    force: true,
    reason: "update.run",
  });
  await fixture.withRunningGateway(async ({ captureSignal, start, exited }) => {
    captureSignal("SIGUSR2")();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
    captureSignal("SIGINT")();
    await expect(exited).resolves.toBe(0);
  });
  expect(fixture.recordUpdateRestartFence).toHaveBeenCalledExactlyOnceWith(
    undefined,
    expect.any(Number),
  );
});

it("records the update restart fence on the wall clock the update ledger uses", async () => {
  const wallClock = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => wallClock() + 10_000);
  fixture.consumeGatewayRestartIntentPayload.mockResolvedValueOnce({
    force: true,
    reason: "update.run",
    updateRunId: "clock-step-run",
  });
  let signalledAtMs = 0;
  await fixture.withRunningGateway(async ({ captureSignal, start, exited }) => {
    signalledAtMs = Date.now();
    captureSignal("SIGUSR2")();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
    captureSignal("SIGINT")();
    await expect(exited).resolves.toBe(0);
  });
  const [runId, fenceAtMs] = fixture.recordUpdateRestartFence.mock.calls[0] ?? [];
  expect(runId).toBe("clock-step-run");
  expect(Math.abs((fenceAtMs ?? 0) - signalledAtMs)).toBeLessThan(1_000);
});

it.each(["drained", "retained", "failed"])(
  "closes the accounting lifetime only after late cleanup (%s)",
  async (outcome) => {
    const file = path.join(tempDirs.make("gateway-timeline-"), "timeline.jsonl");
    vi.stubEnv("OPENCLAW_DIAGNOSTICS", "timeline");
    vi.stubEnv("OPENCLAW_DIAGNOSTICS_TIMELINE_PATH", file);
    const events = () => {
      flushDiagnosticsTimeline();
      return readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    };
    if (outcome === "retained") {
      const create = cleanupOwner.createGatewayRunCleanup;
      vi.spyOn(cleanupOwner, "createGatewayRunCleanup").mockImplementation((...args) => {
        const owner = create(...args);
        vi.spyOn(owner, "drained", "get").mockReturnValue(false);
        return owner;
      });
    }
    const late = createLifecycleGate();
    fixture.hasManagedProviderLocalServices.mockReturnValue(true);
    fixture.stopManagedProviderLocalServices.mockImplementationOnce(async () => {
      await late.wait();
      emitTrustedDiagnosticEvent({
        type: "model.usage",
        provider: "fixture",
        model: "auxiliary",
        completionId: "completion",
        attemptId: "attempt",
        usageReport: { state: "available" },
        usage: { input: 3, output: 2 },
      });
      if (outcome === "failed") {
        throw new Error("fixture retained cleanup failure");
      }
    });
    await fixture.withRunningGateway(async ({ captureSignal, loopPromise }) => {
      captureSignal("SIGTERM")();
      try {
        await late.entered;
        expect(events().some((event) => event.name === "timeline.capture.completed")).toBe(false);
      } finally {
        late.release();
        await expect(loopPromise).resolves.toBe(outcome === "failed" ? 1 : 0);
      }
      const rows = events();
      const usage = rows.findIndex((event) => event.name === "model.usage");
      const terminal = rows.findIndex((event) => event.name === "timeline.capture.completed");
      expect(usage).toBeGreaterThan(-1);
      expect(terminal).toBeGreaterThan(usage);
      expect(rows[terminal]).toMatchObject({ attributes: { complete: outcome === "drained" } });
    }, true);
  },
);
