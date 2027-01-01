import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  areDiagnosticsEnabledForProcess,
  onTrustedInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import { markTrustedOtelDiagnosticListener } from "../infra/diagnostic-otel-listener-provenance.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";
import { recordGatewayBootRestart } from "../infra/gateway-boot-restart.js";
import { createMainThreadStallMonitor, getMainThreadTaskName } from "../infra/main-thread-stall.js";
import { captureWorkerStartObserver } from "../infra/worker-request-diagnostics.js";
import {
  getDiagnosticStabilitySnapshot,
  startDiagnosticStabilityRecorder,
  stopDiagnosticStabilityRecorder,
} from "../logging/diagnostic-stability.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createDeferredCore } from "../shared/deferred.js";

const eventLoopDelay = vi.hoisted(() => ({
  instances: [] as Array<{
    disable: ReturnType<typeof vi.fn>;
    enable: ReturnType<typeof vi.fn>;
    percentile: ReturnType<typeof vi.fn>;
    reset: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock("node:perf_hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:perf_hooks")>();
  return {
    ...actual,
    monitorEventLoopDelay: vi.fn(() => {
      const instance = {
        disable: vi.fn(),
        enable: vi.fn(),
        percentile: vi.fn(() => 0),
        reset: vi.fn(),
      };
      eventLoopDelay.instances.push(instance);
      return { ...instance, max: 0 };
    }),
  };
});

import { logGatewaySidecarsReady } from "./server-startup-readiness.js";
import { createGatewayStartupTrace } from "./server-startup-trace.js";

function onOtelPhase(listener: Parameters<typeof onTrustedInternalDiagnosticEvent>[0]) {
  return onTrustedInternalDiagnosticEvent(markTrustedOtelDiagnosticListener(listener), {
    include: ["diagnostic.phase.completed"],
  });
}

describe("gateway startup trace", () => {
  const originalArgv = process.argv;
  beforeEach(() => {
    eventLoopDelay.instances.length = 0;
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.argv = originalArgv;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([true, false])(
    "keeps early and late phases under their own boot with tracing=%s",
    async (tracing) => {
      const enabled = areDiagnosticsEnabledForProcess();
      setDiagnosticsEnabledForProcess(true);
      const detach = tracing
        ? registerDiagnosticTracePropagationBridge({
            prepareEvent: () => {},
            resolveTraceContext: (trace) => trace,
          })
        : undefined;
      const roots = new Map<string, { spanId: string; kind: string }>();
      const children: { name: string; trusted: boolean; parent?: string }[] = [];
      const unsubscribe = onOtelPhase((event, metadata) => {
        if (event.type !== "diagnostic.phase.completed") {
          return;
        }
        const { name, trace } = event;
        if (name === "gateway.startup" && trace?.spanId) {
          roots.set(trace.traceId, {
            spanId: trace.spanId,
            kind: String(event.details?.restartKind ?? "no history"),
          });
          return;
        }
        const root = trace && roots.get(trace.traceId);
        children.push({
          name,
          trusted: metadata.trusted,
          parent: trace
            ? root && root.spanId === trace.parentSpanId
              ? root.kind
              : "missing"
            : undefined,
        });
      });
      const log = createSubsystemLogger("gateway-startup-test");
      const publish = () => ({ ready: true, coreReady: true, failing: [], uptimeMs: 1 });
      const ready = (startupTrace: ReturnType<typeof createGatewayStartupTrace>) =>
        logGatewaySidecarsReady({
          log,
          startupTrace,
          getReadiness: Object.assign(publish, { prepare: async () => ({ publish }) }),
          loadedPluginCount: 1,
          postReadySidecarCount: 0,
        });
      try {
        recordGatewayBootRestart({ kind: "first_start" }, Date.now());
        const first = createGatewayStartupTrace(log);
        await first.measure("sidecars.total", () => first.measure("sidecars.channels", () => {}));
        await ready(first);
        recordGatewayBootRestart({ kind: "manual" }, Date.now());
        const second = createGatewayStartupTrace(log);
        await first.measure("post-ready.startup-maintenance", () => {});
        await second.measure("sidecars.total", () => {});
        await ready(second);
        recordGatewayBootRestart({ kind: "config" }, Date.now());
        const interrupted = createGatewayStartupTrace(log);
        await expect(
          interrupted.measure("sidecars.total", () => {
            throw new Error("startup interrupted");
          }),
        ).rejects.toThrow("startup interrupted");
        interrupted.close();
        interrupted.close();
        recordGatewayBootRestart({ kind: "crash" }, Date.now());
        createGatewayStartupTrace(log).close();
        const withoutHistory = createGatewayStartupTrace(log);
        await withoutHistory.measure("sidecars.total", () => {});
        await ready(withoutHistory);
        await waitForDiagnosticEventsDrained();
        expect([...roots.values()].map(({ kind }) => kind)).toEqual(
          tracing
            ? ["first_start", "manual", "config", "crash", "no history"]
            : ["first_start", "manual"],
        );
        const child = (name: string, kind: string) => ({
          name,
          trusted: tracing,
          parent: tracing ? kind : undefined,
        });
        expect(children).toEqual([
          child("sidecars.channels", "first_start"),
          child("sidecars.total", "first_start"),
          child("post-ready.startup-maintenance", "first_start"),
          child("sidecars.total", "manual"),
          child("sidecars.total", "config"),
          child("sidecars.total", "no history"),
        ]);
      } finally {
        unsubscribe();
        detach?.();
        setDiagnosticsEnabledForProcess(enabled);
      }
    },
  );

  it.each(["same", "changed", "initially off"])(
    "only reuses a startup parent from the same collector (%s)",
    async (destination) => {
      const exported = { traceId: "1234567890abcdef1234567890abcdef", spanId: "fedcba0987654321" };
      const first =
        destination !== "initially off"
          ? registerDiagnosticTracePropagationBridge({
              prepareEvent: () => {},
              traceDestinationKey: "first",
              resolveTraceContext: () => exported,
            })
          : undefined;
      recordGatewayBootRestart({ kind: "manual" }, Date.now());
      const startup = createGatewayStartupTrace(createSubsystemLogger("gateway-startup-test"));
      try {
        startup.mark("sidecars.ready");
      } finally {
        first?.();
      }
      const second = registerDiagnosticTracePropagationBridge({
        prepareEvent: () => {},
        traceDestinationKey: destination === "changed" ? "second" : "first",
        resolveTraceContext: () => undefined,
      });
      const phases = vi.fn();
      const unsubscribe = onOtelPhase(phases);
      try {
        await startup.measure("post-ready.startup-maintenance", () => {});
        expect(phases).toHaveBeenCalledOnce();
        const [event, metadata] = phases.mock.calls[0]!;
        expect(metadata.trusted).toBe(destination === "same");
        if (destination === "same") {
          expect(event.trace).toMatchObject({
            traceId: exported.traceId,
            parentSpanId: exported.spanId,
          });
        } else {
          expect(event.trace).toBeUndefined();
        }
      } finally {
        startup.close();
        unsubscribe();
        second();
      }
    },
  );

  it("does not replay buffered phases to a different collector before readiness", async () => {
    const attach = (traceDestinationKey: string) =>
      registerDiagnosticTracePropagationBridge({
        traceDestinationKey,
        prepareEvent: () => {},
        resolveTraceContext: (trace) => trace,
      });
    const startup = createGatewayStartupTrace(createSubsystemLogger("gateway-startup-test"));
    const first = attach("first");
    try {
      await startup.measure("sidecars.total", () => {});
    } finally {
      first();
    }
    const second = attach("second");
    const names: string[] = [];
    const unsubscribe = onOtelPhase((event) => {
      if (event.type === "diagnostic.phase.completed") {
        names.push(event.name);
      }
    });
    try {
      await startup.measure("sidecars.channels", () => {});
      startup.mark("sidecars.ready");
      expect(names).toEqual(["gateway.startup", "sidecars.channels"]);
    } finally {
      startup.close();
      unsubscribe();
      second();
    }
  });

  it("reports startup phase overflow on the root without creating extra roots", async () => {
    const detach = registerDiagnosticTracePropagationBridge({
      prepareEvent: () => {},
      resolveTraceContext: (trace) => trace,
    });
    let dropped: unknown;
    let children = 0;
    let roots = 0;
    const unsubscribe = onOtelPhase((event) => {
      if (event.type === "diagnostic.phase.completed") {
        if (event.trace?.parentSpanId) {
          children++;
        } else {
          roots++;
          dropped = event.details?.phasesDropped;
        }
      }
    });
    const startup = createGatewayStartupTrace(createSubsystemLogger("gateway-startup-test"));
    try {
      for (let i = 0; i < 514; i++) {
        await startup.measure("sidecars.total", () => {});
      }
      startup.mark("sidecars.ready");
      expect({ roots, children, dropped }).toEqual({ roots: 1, children: 512, dropped: 2 });
    } finally {
      startup.close();
      unsubscribe();
      detach();
    }
  });

  it("records each traced startup phase in stability immediately and exports it only once", async () => {
    const detach = registerDiagnosticTracePropagationBridge({
      prepareEvent: () => {},
      resolveTraceContext: (trace) => trace,
    });
    const names: string[] = [];
    const unsubscribe = onOtelPhase((event) => {
      if (event.type === "diagnostic.phase.completed") {
        names.push(event.name);
      }
    });
    startDiagnosticStabilityRecorder();
    const local = () =>
      getDiagnosticStabilitySnapshot({ type: "diagnostic.phase.completed" }).events.map(
        (event) => event.phase,
      );
    const startup = createGatewayStartupTrace(createSubsystemLogger("gateway-startup-test"));
    try {
      await startup.measure("sidecars.total", () => {});
      expect(local()).toEqual(["sidecars.total"]);
      expect(names).toEqual([]);
      startup.mark("sidecars.ready");
      await startup.measure("post-ready.startup-maintenance", () => {});
      expect(local()).toEqual(["sidecars.total", "post-ready.startup-maintenance"]);
      expect(names).toEqual([
        "gateway.startup",
        "sidecars.total",
        "post-ready.startup-maintenance",
      ]);
    } finally {
      startup.close();
      stopDiagnosticStabilityRecorder();
      unsubscribe();
      detach();
    }
  });

  it("reports plugin worker starts for a completed startup step", () => {
    vi.stubEnv("OPENCLAW_GATEWAY_STARTUP_TRACE", "0");
    const info = vi.fn();
    const trace = createGatewayStartupTrace({ info } as never);
    const name = "plugins.gateway-load.plugin.first";
    try {
      trace.run(name, () => {
        captureWorkerStartObserver(
          new URL("plugin-generation-preparation.worker.js", import.meta.url),
        )?.();
      });
      trace.detail(name, [["loadAndRegisterMs", 2]]);
      expect(info.mock.calls.map(([message]) => message)).toEqual([
        `startup trace: ${name} loadAndRegisterMs=2.0 workersStarted=1 workerScripts=plugin-generation-preparation.worker.js:1`,
      ]);
    } finally {
      trace.close();
    }
  });

  it.each([
    { trace: "0", duration: 249, fail: false, nested: false, visible: false },
    { trace: undefined, duration: 250, fail: false, nested: false, visible: true },
    { trace: "0", duration: 500, fail: true, nested: false, visible: true },
    { trace: "1", duration: 500, fail: false, nested: false, visible: true },
    { trace: "0", duration: 500, fail: false, nested: true, visible: false },
  ])(
    "reports slow service startup once without payloads ($trace, $duration ms, failure=$fail, nested=$nested)",
    async ({ trace: enabled, duration, fail, nested, visible }) => {
      vi.stubEnv("OPENCLAW_GATEWAY_STARTUP_TRACE", enabled);
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const log = createSubsystemLogger("gateway-startup-test");
      const info = vi.spyOn(log, "info").mockImplementation(() => {});
      const trace = createGatewayStartupTrace(log, 0);
      const name = `sidecars.plugin-services.plugin-a.service-a${nested ? ".remote-request" : ""}`;
      const failure = new Error("synthetic sensitive service payload");
      try {
        const measured = trace.measure(name, () => {
          now += duration;
          if (fail) {
            throw failure;
          }
        });
        if (fail) {
          await expect(measured).rejects.toBe(failure);
        } else {
          await measured;
        }
        expect(info.mock.calls.map(([message]) => message).join("\n")).not.toContain(
          failure.message,
        );
        expect(info.mock.calls.map(([message]) => message)).toEqual(
          visible
            ? [
                expect.stringContaining(
                  `startup trace: ${name} ${duration.toFixed(1)}ms total=${duration.toFixed(1)}ms eventLoopMax=0.0ms outcome=${fail ? "failure" : "success"}`,
                ),
              ]
            : [],
        );
      } finally {
        trace.close();
      }
    },
  );

  it.each([
    { updateCanary: false, markers: 2 },
    { updateCanary: true, markers: 0 },
    { updateCanary: true, markers: 1 },
    { updateCanary: true, markers: 2 },
    { updateCanary: true, markers: 3 },
  ])(
    "reports completed Gateway milestones only to a supporting updater ($updateCanary, $markers)",
    async ({ updateCanary, markers }) => {
      vi.stubEnv("OPENCLAW_GATEWAY_STARTUP_TRACE", "0");
      process.argv = [
        "node",
        "openclaw",
        "gateway",
        "run",
        ...Array.from({ length: markers }, () => "--update-canary"),
      ];
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const trace = createGatewayStartupTrace({ info: vi.fn() } as never, 0, updateCanary);
      trace.detail("state.schema-preflight", [["agents", 2]]);
      await trace.measure("config.snapshot", async () => {});
      await expect(
        trace.measure("plugins.bootstrap", async () => {
          throw new Error("plugin startup failed");
        }),
      ).rejects.toThrow("plugin startup failed");
      trace.mark("http.bound");
      trace.mark("tick.1");
      await trace.measure("plugins.bootstrap.tick.2", async () => {});
      trace.close();
      trace.mark("ready");

      const progress = stderr.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("openclaw-update-canary-progress: "));
      expect(progress).toEqual(
        updateCanary && markers >= 2
          ? [
              "openclaw-update-canary-progress: config.snapshot\n",
              "openclaw-update-canary-progress: http.bound\n",
            ]
          : [],
      );
    },
  );

  it.skipIf(Boolean(process.versions.bun))(
    "labels a startup step only while it runs, without dropping other async context",
    async () => {
      vi.useFakeTimers();
      let now = 0;
      const monitor = createMainThreadStallMonitor(() => now);
      monitor.setEventLoopSampling(true);
      const trace = createGatewayStartupTrace({ info: vi.fn() } as never);
      const admission = new AsyncLocalStorage<string>();
      const nestedGate = createDeferredCore();
      const recurringGate = createDeferredCore();
      const observe = () => {
        now += 300;
        return [getMainThreadTaskName(), admission.getStore()];
      };
      let nested: Promise<unknown> | undefined;
      let nestedAfterItsStep: unknown;
      let recurring: Promise<unknown> | undefined;
      try {
        await admission.run("admitted", () =>
          trace.measure("runtime.post-attach", async () => {
            await trace.measure("sidecars.channels", () => {
              nested = nestedGate.promise.then(observe);
            });
            nestedGate.resolve();
            nestedAfterItsStep = await nested;
            recurring = recurringGate.promise.then(observe);
          }),
        );
        const duringStartup = monitor.drain().stalls;
        recurringGate.resolve();
        expect(await recurring).toEqual([undefined, "admitted"]);
        expect(monitor.drain().stalls).toEqual([]);
        expect(nestedAfterItsStep).toEqual(["gateway.ready", "admitted"]);
        expect(duringStartup).toMatchObject([{ task: "gateway.ready", elapsedMs: 300 }]);
      } finally {
        monitor.stop();
        trace.close();
        vi.useRealTimers();
      }
    },
  );

  it("closes the event-loop monitor once without allowing it to reopen", () => {
    vi.stubEnv("OPENCLAW_GATEWAY_STARTUP_TRACE", "1");
    const trace = createGatewayStartupTrace({ info: vi.fn() } as never);

    trace.close();
    trace.close();
    trace.setConfig({});
    trace.mark("ready");

    expect(eventLoopDelay.instances).toHaveLength(1);
    expect(eventLoopDelay.instances[0]?.enable).toHaveBeenCalledOnce();
    expect(eventLoopDelay.instances[0]?.disable).toHaveBeenCalledOnce();
  });

  it("keeps tracing after a measured error until startup reaches a terminal outcome", async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_STARTUP_TRACE", "1");
    const trace = createGatewayStartupTrace({ info: vi.fn() } as never);

    await expect(
      trace.measure("sidecars.channel-start", async () => {
        throw new Error("channel unavailable");
      }),
    ).rejects.toThrow("channel unavailable");

    expect(eventLoopDelay.instances[0]?.disable).not.toHaveBeenCalled();
    trace.mark("sidecars.ready");
    expect(eventLoopDelay.instances[0]?.reset).toHaveBeenCalled();
    expect(eventLoopDelay.instances[0]?.disable).not.toHaveBeenCalled();

    trace.mark("ready");
    expect(eventLoopDelay.instances[0]?.disable).toHaveBeenCalledOnce();
  });
});
