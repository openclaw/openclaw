import { expect, it, vi } from "vitest";
import {
  createMetricsHarness,
  type TrustedExporterInternalDiagnostics,
} from "./service.test-helpers.js";

// mock-isolation: Keep Gateway runtime initialization outside the fixture; scrape as a read-authorized operator.
vi.mock("openclaw/plugin-sdk/gateway-request-authority", () => ({
  getGatewayRequestAuthorityV1: () => ({ scopes: ["operator.read"] }),
}));

it("replaces live owner counts through idle, source retirement, and exporter restart", () => {
  type Listener = Parameters<
    NonNullable<TrustedExporterInternalDiagnostics["onGatewayWorkMetrics"]>
  >[0];
  let snapshot: Parameters<Listener>[0] = {
    sessions: { running: 3, queued: 1 },
    work: { agentRuns: 4, chatRuns: 3, queuedTurns: 2 },
  };
  let listener: Listener | undefined;
  const metrics = createMetricsHarness(undefined, {}, (next) => {
    listener = next;
    next(snapshot);
    return () => {
      listener = undefined;
    };
  });
  const publish = (next: Parameters<Listener>[0]) => {
    snapshot = next;
    listener?.(next);
  };
  try {
    expect(metrics.render()).toContain('openclaw_sessions_active{state="running"} 3');
    expect(metrics.render()).toContain('openclaw_sessions_active{state="queued"} 1');
    expect(metrics.render()).toContain('openclaw_gateway_active_work{kind="agentRuns"} 4');
    expect(metrics.render()).toContain('openclaw_gateway_active_work{kind="chatRuns"} 3');
    expect(metrics.render()).toContain('openclaw_gateway_active_work{kind="queuedTurns"} 2');
    for (let index = 0; index < 60; index++) {
      metrics.record({ type: "session.state", state: "processing" });
    }
    publish({
      sessions: { running: 0, queued: 0 },
      work: { agentRuns: 0, chatRuns: 0, queuedTurns: 0 },
    });
    const idle = metrics.render();
    expect(idle).toContain('openclaw_session_state_total{reason="none",state="processing"} 60');
    expect(idle).toContain('openclaw_sessions_active{state="running"} 0');
    expect(idle).toContain('openclaw_sessions_active{state="queued"} 0');
    expect(idle).toContain('openclaw_gateway_active_work{kind="agentRuns"} 0');
    expect(idle).toContain('openclaw_gateway_active_work{kind="chatRuns"} 0');
    expect(idle).toContain('openclaw_gateway_active_work{kind="queuedTurns"} 0');
    expect(idle).toContain("# TYPE openclaw_sessions_active gauge");
    expect(idle).toContain("# TYPE openclaw_gateway_active_work gauge");
    publish(undefined);
    expect(metrics.render()).not.toContain("openclaw_sessions_active");
    expect(metrics.render()).not.toContain("openclaw_gateway_active_work");

    metrics.stop();
    expect(listener).toBeUndefined();
    publish({
      sessions: { running: 1, queued: 0 },
      work: { agentRuns: 1, chatRuns: 1, queuedTurns: 0 },
    });
    expect(metrics.render()).toBe("");
    metrics.start();
    expect(metrics.render()).toContain('openclaw_sessions_active{state="running"} 1');
    expect(metrics.render()).not.toContain("openclaw_session_state_total");
  } finally {
    metrics.stop();
  }
});

it("scrapes fixed registry gauges and cumulative counters only while diagnostics are enabled", () => {
  const snapshot = {
    contexts: 2,
    claims: 3,
    queuedLeases: 1,
    deferred: 1,
    oldestDeferredSeconds: 4.5,
    installs: 8,
    replacements: 1,
    clears: 3,
    sweeps: 2,
  };
  const read = vi.fn(() => snapshot);
  const stop = vi.fn();
  const collect = vi.fn(() => ({ read, stop }));
  const disabled = createMetricsHarness(
    undefined,
    { diagnostics: { enabled: false } },
    undefined,
    collect,
  );
  try {
    expect(disabled.render()).not.toContain("openclaw_agent_run_registry_");
    expect(collect).not.toHaveBeenCalled();
  } finally {
    disabled.stop();
  }
  const metrics = createMetricsHarness(
    undefined,
    { diagnostics: { enabled: true } },
    undefined,
    collect,
  );
  try {
    expect(read).not.toHaveBeenCalled();
    const samples = () =>
      metrics
        .render()
        .split("\n")
        .filter((line) => line.startsWith("openclaw_agent_run_registry_"))
        .toSorted();
    const expected = [
      "openclaw_agent_run_registry_contexts 2",
      "openclaw_agent_run_registry_claims 3",
      "openclaw_agent_run_registry_queued_leases 1",
      "openclaw_agent_run_registry_deferred_clears 1",
      "openclaw_agent_run_registry_oldest_deferred_clear_seconds 4.5",
      "openclaw_agent_run_registry_installs_total 8",
      "openclaw_agent_run_registry_replacements_total 1",
      'openclaw_agent_run_registry_removals_total{reason="clear"} 3',
      'openclaw_agent_run_registry_removals_total{reason="sweep"} 2',
    ].toSorted();
    expect(samples()).toEqual(expected);
    expect(samples()).toEqual(expected);
    snapshot.contexts = 0;
    snapshot.clears = 5;
    expect(samples()).toContain("openclaw_agent_run_registry_contexts 0");
    expect(samples()).toContain('openclaw_agent_run_registry_removals_total{reason="clear"} 5');
  } finally {
    metrics.stop();
  }
  expect(stop).toHaveBeenCalledOnce();
  expect(metrics.render()).not.toContain("openclaw_agent_run_registry_");
});

it("samples cleanup waits and absolute late settlements without double counting", () => {
  const step = {
    step: "embedded-abort-settle",
    pending: 1,
    oldestSeconds: 12,
    timeouts: 4,
    success: 2,
    rejection: 1,
  };
  const wait = { reason: "streaming_idle", sessions: 1, messages: 45 };
  const stop = vi.fn();
  const collect = vi.fn(() => ({ read: () => ({ steps: [step], waits: [wait] }), stop }));
  const disabled = createMetricsHarness(
    undefined,
    { diagnostics: { enabled: false } },
    undefined,
    undefined,
    collect,
  );
  disabled.stop();
  expect(collect).not.toHaveBeenCalled();
  const metrics = createMetricsHarness(
    undefined,
    { diagnostics: { enabled: true } },
    undefined,
    undefined,
    collect,
  );
  try {
    for (const text of [metrics.render(), metrics.render()]) {
      expect(text).toContain('openclaw_agent_cleanup_pending{step="embedded-abort-settle"} 1');
      expect(text).toContain(
        'openclaw_agent_cleanup_oldest_pending_seconds{step="embedded-abort-settle"} 12',
      );
      expect(text).toContain(
        'openclaw_agent_cleanup_timeouts_total{step="embedded-abort-settle"} 4',
      );
      expect(text).toContain(
        'openclaw_agent_cleanup_late_settlements_total{outcome="success",step="embedded-abort-settle"} 2',
      );
      expect(text).toContain(
        'openclaw_agent_cleanup_late_settlements_total{outcome="rejection",step="embedded-abort-settle"} 1',
      );
      expect(text).toContain('openclaw_agent_cleanup_waiting_sessions{reason="streaming_idle"} 1');
      expect(text).toContain('openclaw_agent_cleanup_waiting_messages{reason="streaming_idle"} 45');
    }
    wait.messages = 0;
    expect(metrics.render()).toContain(
      'openclaw_agent_cleanup_waiting_messages{reason="streaming_idle"} 0',
    );
  } finally {
    metrics.stop();
  }
  expect(stop).toHaveBeenCalledOnce();
});
