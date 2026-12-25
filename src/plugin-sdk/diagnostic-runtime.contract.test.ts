import {
  formatDiagnosticTraceparent,
  getActiveDiagnosticTraceContext,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { expect, it } from "vitest";
import { runWithDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";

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
