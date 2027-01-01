import {
  formatDiagnosticTraceparent,
  getActiveDiagnosticTraceContext,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import type { OpenClawPluginServiceContext } from "openclaw/plugin-sdk/plugin-entry";
import { expect, it, vi } from "vitest";
import { runWithDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import {
  noteChannelTurnOutcome,
  noteChannelTurnRetry,
  registerDiagnosticTracePropagationBridge,
  runWithChannelTurnTrace,
  runWithExportedDiagnosticTraceContext,
} from "../infra/diagnostic-trace-propagation.js";

it("connects channel lifecycle and deferred delivery through the service bridge", async () => {
  const scope = { traceId: "1".repeat(32), spanId: "2".repeat(16) };
  type Register = NonNullable<
    NonNullable<
      OpenClawPluginServiceContext["internalDiagnostics"]
    >["registerTracePropagationBridge"]
  >;
  const register: Register = registerDiagnosticTracePropagationBridge;
  const finish = vi.fn();
  const outcome = vi.fn();
  const retry = vi.fn();
  const stop = register({
    resolveTraceContext: () => undefined,
    startChannelTurn: (trace, channel) =>
      trace.spanId === scope.spanId && channel === "discord" ? finish : undefined,
    retryChannelTurn: retry,
    noteChannelTurnOutcome: outcome,
    resolveDeliveryParent: (trace) => (trace.spanId === scope.spanId ? "retained" : undefined),
  });
  try {
    await runWithExportedDiagnosticTraceContext(scope, () =>
      runWithChannelTurnTrace("discord", "prepared", {}, async () => {
        noteChannelTurnRetry()?.(true);
        noteChannelTurnOutcome("skipped");
      }),
    );
    expect(retry).toHaveBeenCalledExactlyOnceWith(scope, "waiting");
    expect(outcome).toHaveBeenCalledExactlyOnceWith(scope, "skipped");
    expect(finish).toHaveBeenCalledExactlyOnceWith(false);
  } finally {
    stop();
  }
});

it("lets plugins propagate only a matching active span", async () => {
  const scope = { traceId: "1".repeat(32), spanId: "2".repeat(16) };
  const exported = {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: "00f067aa0ba902b7",
    traceFlags: "00",
  };
  await runWithDiagnosticTraceContext(scope, async () => {
    expect(getActiveDiagnosticTraceContext()).toBeUndefined();
    const stop = registerDiagnosticTracePropagationBridge({
      resolveTraceContext: (trace) => (trace.spanId === scope.spanId ? exported : undefined),
    });
    try {
      await Promise.resolve();
      const active = getActiveDiagnosticTraceContext();
      expect(Object.isFrozen(active)).toBe(true);
      expect(formatDiagnosticTraceparent(active)).toBe(
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00",
      );
      runWithDiagnosticTraceContext({ ...scope, spanId: "3".repeat(16) }, () => {
        expect(getActiveDiagnosticTraceContext()).toBeUndefined();
      });
      runWithDiagnosticTraceContext(undefined, () => {
        expect(getActiveDiagnosticTraceContext()).toBeUndefined();
      });
    } finally {
      stop();
    }
  });
});
