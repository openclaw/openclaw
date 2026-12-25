import { createServer } from "node:http";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import { emitAuditHealthSample, registerAuditHealthSource } from "../audit/audit-health.js";
import { recordGatewayWsEvent } from "../gateway/server/ws-connection-diagnostics.js";
import { hasInternalDiagnosticEventInterest } from "../infra/diagnostic-event-listener-presence.js";
import {
  emitTrustedDiagnosticEvent,
  getInternalDiagnosticEventSequence,
  resetDiagnosticEventsForTest,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import {
  hasGatewayWorkMetricsListeners,
  publishGatewayWorkMetrics,
} from "../infra/gateway-work-metrics.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { fetchWithRuntimeDispatcher } from "../infra/net/runtime-fetch.js";
import { ssrfPolicyFromHttpBaseUrlAllowedOrigin } from "../infra/net/ssrf.js";
import { trackWorkerRequest } from "../infra/worker-request-diagnostics.js";
import type { DiagnosticEventPayload } from "../plugin-sdk/diagnostic-runtime.js";
import { onTrustedInternalDiagnosticEvent as onTestDiagnosticEvent } from "../plugin-sdk/plugin-test-runtime.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { withPluginRuntimePluginScope } from "./runtime/gateway-request-scope.js";
import { createExporterDiagnosticsForTest } from "./service-diagnostics.test-support.js";

afterEach(() => {
  publishGatewayWorkMetrics(undefined);
  resetDiagnosticEventsForTest();
  vi.restoreAllMocks();
});

const createExporterDiagnostics = () => createExporterDiagnosticsForTest("diagnostics-prometheus");

it("counts guarded and ambient wire bodies by family through redirects and exporter retirement", async ({
  signal,
}) => {
  const payload = "synthetic stream body ".repeat(20);
  const compressed = gzipSync(payload);
  const listener = await reserveTestPortListener({
    offsets: [0],
    signal,
    createListener: () =>
      createServer((request, response) => {
        if (request.url === "/redirect") {
          response.writeHead(302, { location: "/gzip" }).end();
        } else if (request.url === "/gzip") {
          response.writeHead(200, { "content-encoding": "gzip" }).end(compressed);
        } else {
          response.end("done");
        }
      }),
  });
  const origin = `http://127.0.0.1:${listener.claim.port}`;
  const policy = ssrfPolicyFromHttpBaseUrlAllowedOrigin(origin);
  const { lease, diagnostics } = createExporterDiagnostics();
  const read = diagnostics.collectOutboundHttpBodyMetrics?.().read;
  const snapshot = () => structuredClone(read?.() ?? []);
  const before = snapshot();
  try {
    const provider = async () => {
      const { response, release } = await fetchWithSsrFGuard({
        url: `${origin}/redirect`,
        outboundHttpFamily: "provider",
        policy,
      });
      try {
        return await response.text();
      } finally {
        await release();
      }
    };
    const plugin = () =>
      withPluginRuntimePluginScope({ pluginId: "synthetic" }, async () => {
        const { response, release } = await fetchWithSsrFGuard({ url: origin, policy });
        try {
          return await response.text();
        } finally {
          await release();
        }
      });
    expect(
      await Promise.all([
        provider(),
        plugin(),
        fetchWithRuntimeDispatcher(origin).then((response) => response.text()),
      ]),
    ).toEqual([payload, "done", "done"]);
    const after = snapshot();
    expect(
      after.map(({ family, requests, chunks, bytes }, index) => ({
        family,
        requests: requests - before[index]!.requests,
        chunks: chunks - before[index]!.chunks,
        bytes: bytes - before[index]!.bytes,
      })),
    ).toEqual([
      { family: "provider", requests: 2, chunks: 1, bytes: compressed.byteLength },
      { family: "web-fetch", requests: 0, chunks: 0, bytes: 0 },
      { family: "media", requests: 0, chunks: 0, bytes: 0 },
      { family: "mcp", requests: 0, chunks: 0, bytes: 0 },
      { family: "plugin", requests: 1, chunks: 1, bytes: 4 },
      { family: "other", requests: 1, chunks: 1, bytes: 4 },
    ]);
    lease.revoke();
    expect(await plugin()).toBe("done");
    expect(snapshot()).toEqual(after);
  } finally {
    lease.revoke();
    try {
      await listener.releaseListener();
    } finally {
      await listener.claim.release();
    }
  }
});

it("replays owner work and revokes its subscription with the exporter capability", () => {
  const { lease, diagnostics } = createExporterDiagnostics();
  const received = vi.fn();
  const snapshot = {
    sessions: { running: 1, queued: 0 },
    work: { agentRuns: 1, chatRuns: 1, queuedTurns: 0 },
  };
  publishGatewayWorkMetrics(snapshot);
  try {
    diagnostics.onGatewayWorkMetrics!(received);
    expect(received.mock.calls).toEqual([[snapshot]]);
    expect(hasGatewayWorkMetricsListeners()).toBe(true);
    publishGatewayWorkMetrics(undefined);
    expect(received.mock.calls).toEqual([[snapshot], [undefined]]);
    lease.revoke();
    expect(hasGatewayWorkMetricsListeners()).toBe(false);
    publishGatewayWorkMetrics(snapshot);
    expect(received).toHaveBeenCalledTimes(2);
    expect(() => diagnostics.onGatewayWorkMetrics!(received)).toThrow("no longer active");
  } finally {
    lease.revoke();
  }
});

it("samples audit health only for interested callbacks during the exporter lease", async () => {
  const { lease, diagnostics } = createExporterDiagnostics();
  const legacy = vi.fn<(event: DiagnosticEventPayload) => void>();
  const testLegacy = vi.fn<(event: DiagnosticEventPayload) => void>();
  const ordinary = vi.fn();
  const audit = vi.fn();
  const excluded = vi.fn();
  const readGauges = vi.fn(() => ({ writers: 3 }));
  const stopSource = registerAuditHealthSource(readGauges);
  const testOptions = { includePrivateData: false, onAuditHealth: excluded };
  const stopTestListener = onTestDiagnosticEvent(
    (event) => {
      expectTypeOf(event).toEqualTypeOf<DiagnosticEventPayload>();
      testLegacy(event);
    },
    undefined,
    testOptions,
  );
  try {
    expectTypeOf<NonNullable<Parameters<typeof onTestDiagnosticEvent>[2]>>().not.toHaveProperty(
      "onAuditHealth",
    );
    expect(hasInternalDiagnosticEventInterest("audit.health")).toBe(false);
    expectTypeOf(onTestDiagnosticEvent).toMatchTypeOf<typeof diagnostics.onEvent>();
    expectTypeOf(diagnostics.onEvent).toMatchTypeOf<typeof onTestDiagnosticEvent>();
    expectTypeOf<Parameters<typeof diagnostics.onEvent>[1]>().toEqualTypeOf<
      Parameters<typeof onTestDiagnosticEvent>[1]
    >();
    diagnostics.onEvent(legacy);
    diagnostics.onEvent(excluded, { exclude: ["log.record"] });
    expect(hasInternalDiagnosticEventInterest("audit.health")).toBe(false);
    emitAuditHealthSample();
    expect(readGauges).not.toHaveBeenCalled();

    diagnostics.onEvent(ordinary, { include: ["log.record"] }, { onAuditHealth: audit });
    expect(hasInternalDiagnosticEventInterest("audit.health")).toBe(true);
    emitAuditHealthSample();
    emitTrustedDiagnosticEvent({ type: "log.record", level: "INFO", message: "synthetic" });
    await waitForDiagnosticEventsDrained();
    expect(readGauges).toHaveBeenCalledOnce();
    expect(audit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "audit.health", writers: 3 }),
      expect.objectContaining({ internal: true }),
    );
    expect(excluded).not.toHaveBeenCalled();
    for (const listener of [ordinary, legacy, testLegacy]) {
      expect(listener.mock.calls.map(([event]) => event.type)).toEqual(["log.record"]);
    }

    emitAuditHealthSample();
    lease.revoke();
    await waitForDiagnosticEventsDrained();
    expect(audit).toHaveBeenCalledTimes(1);
    expect(hasInternalDiagnosticEventInterest("audit.health")).toBe(false);
    emitAuditHealthSample();
    expect(readGauges).toHaveBeenCalledTimes(2);
    expect(() => diagnostics.onEvent(ordinary, undefined, { onAuditHealth: audit })).toThrow(
      "no longer active",
    );
  } finally {
    stopTestListener();
    lease.revoke();
    stopSource();
  }
});

it("delivers worker metrics without diagnostic events while preserving requested events", async () => {
  const { lease, diagnostics } = createExporterDiagnostics();
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const received = vi.fn();
  try {
    diagnostics.onWorkerRequestMetrics?.(() => {
      throw new Error("Synthetic exporter failure");
    });
    diagnostics.onWorkerRequestMetrics?.(received);
    expect(hasInternalDiagnosticEventInterest("worker.request", true)).toBe(false);
    const request = trackWorkerRequest("sqlite_writer", "sessions");
    now = 101;
    const cancelled = new AbortController();
    const aborted = trackWorkerRequest("sqlite_writer", "private-request", cancelled.signal);
    now = 110;
    request.started();
    request.started();
    now = 111;
    cancelled.abort();
    aborted.started();
    aborted.completed();
    now = 135;
    request.completed();
    request.completed();
    expect(received.mock.calls).toEqual([
      ["sqlite_writer", "sessions", "queued", 1, undefined, undefined, undefined],
      ["sqlite_writer", "other", "queued", 2, undefined, undefined, undefined],
      ["sqlite_writer", "sessions", "started", 1, 10, undefined, undefined],
      ["sqlite_writer", "other", "completed", 0, undefined, undefined, { enqueued: 101 }],
      [
        "sqlite_writer",
        "sessions",
        "completed",
        0,
        undefined,
        25,
        { enqueued: 100, dispatched: 110 },
      ],
    ]);

    const events = vi.fn();
    diagnostics.onEvent(events, { include: ["worker.request"] });
    const observed = trackWorkerRequest("extension", "task");
    now = 140;
    observed.started();
    now = 150;
    observed.completed();
    await waitForDiagnosticEventsDrained();
    expect(events.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({
        type: "worker.request",
        kind: "extension",
        requestClass: "task",
        phase: "queued",
        queueDepth: 1,
      }),
      expect.objectContaining({ phase: "started", queueDepth: 0, queueWaitMs: 5 }),
      expect.objectContaining({ phase: "completed", queueDepth: 0, durationMs: 10 }),
    ]);
    expect(events.mock.calls.every(([, metadata]) => metadata.trusted)).toBe(true);
    expect(received).toHaveBeenCalledTimes(8);
  } finally {
    lease.revoke();
  }
});

it("keeps worker metric demand live across subscription, diagnostics disablement, and revocation", () => {
  const { lease, diagnostics } = createExporterDiagnostics();
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const request = trackWorkerRequest("extension", "task");
  const received = vi.fn();
  try {
    const unsubscribe = diagnostics.onWorkerRequestMetrics?.(received);
    now = 110;
    request.started();
    expect(received.mock.calls).toEqual([
      ["extension", "task", "started", 0, 10, undefined, undefined],
    ]);
    setDiagnosticsEnabledForProcess(false);
    request.completed();
    expect(received).toHaveBeenCalledTimes(1);
    setDiagnosticsEnabledForProcess(true);
    const next = trackWorkerRequest("extension", "task");
    expect(received).toHaveBeenCalledTimes(2);
    unsubscribe?.();
    unsubscribe?.();
    next.completed();
    expect(received).toHaveBeenCalledTimes(2);
    diagnostics.onWorkerRequestMetrics?.(received);
    lease.revoke();
    const retired = trackWorkerRequest("extension", "task");
    retired.started();
    retired.completed();
    expect(received).toHaveBeenCalledTimes(2);
    expect(() => diagnostics.onWorkerRequestMetrics?.(received)).toThrow("no longer active");
  } finally {
    request.completed();
    lease.revoke();
  }
});

it("delivers batched WebSocket metrics without allocating diagnostic events and preserves requested snapshots", async () => {
  const { lease, diagnostics } = createExporterDiagnostics();
  const received: unknown[][] = [];
  try {
    diagnostics.onGatewayWsMetrics?.(() => {
      throw new Error("Synthetic exporter failure");
    });
    diagnostics.onGatewayWsMetrics?.(
      (event, count, bytes, wireBytes, buckets, labels, sessionEvent, presenceMode) => {
        received.push([
          event,
          count,
          bytes,
          wireBytes,
          Array.from(buckets),
          labels,
          sessionEvent,
          presenceMode,
        ]);
      },
    );
    const seq = getInternalDiagnosticEventSequence();
    expect(recordGatewayWsEvent("chat", 256)).toBe(true);
    recordGatewayWsEvent("chat", 257);
    recordGatewayWsEvent("chat", 0, undefined, undefined, 42);
    await yieldImmediate();
    await waitForDiagnosticEventsDrained();
    expect(received).toEqual([
      [
        "chat",
        2,
        513,
        42,
        [1, 1, 0, 0, 0, 0, 0, 0, 0],
        ["256", "512", "1024", "2048", "4096", "8192", "16384", "65536", "+Inf"],
        undefined,
        undefined,
      ],
    ]);
    expect(getInternalDiagnosticEventSequence() - seq).toBe(0);

    const events = vi.fn();
    const unsubscribe = diagnostics.onEvent(events, { include: ["gateway.ws.event"] });
    recordGatewayWsEvent("chat", 512);
    await yieldImmediate();
    await waitForDiagnosticEventsDrained();
    const snapshot = events.mock.calls[0]![0];
    expect(snapshot).toMatchObject({
      type: "gateway.ws.event",
      event: "chat",
      count: 1,
      bytes: 512,
      frameBytes: {
        "256": 0,
        "512": 1,
        "1024": 1,
        "2048": 1,
        "4096": 1,
        "8192": 1,
        "16384": 1,
        "65536": 1,
        "+Inf": 1,
      },
    });
    recordGatewayWsEvent("chat", 0, undefined, undefined, 0);
    await yieldImmediate();
    await waitForDiagnosticEventsDrained();
    expect(events.mock.calls[1]![0]).toMatchObject({ count: 0, bytes: 0, wireBytes: 0 });
    expect(events.mock.calls[1]![0].frameBytes).toBeUndefined();
    expect(snapshot.count).toBe(1);
    expect(snapshot.frameBytes["512"]).toBe(1);
    unsubscribe();
    setDiagnosticsEnabledForProcess(false);
    expect(recordGatewayWsEvent("chat", 1)).toBe(false);
    setDiagnosticsEnabledForProcess(true);
    recordGatewayWsEvent("chat", 1);
    lease.revoke();
    await yieldImmediate();
    expect(received).toHaveLength(3);
    expect(recordGatewayWsEvent("chat", 1)).toBe(false);
    expect(() => diagnostics.onGatewayWsMetrics?.(() => {})).toThrow("no longer active");
  } finally {
    lease.revoke();
  }
});

it("retires cleanup and registry snapshots with the trusted exporter capability", () => {
  const { lease, diagnostics } = createExporterDiagnostics();
  try {
    const cleanup = diagnostics.collectAgentCleanupMetrics?.();
    expect(cleanup?.read()?.steps).toHaveLength(11);
    const collector = diagnostics.collectAgentRunRegistryMetrics?.();
    expect(collector?.read()?.contexts).toEqual(expect.any(Number));
    lease.revoke();
    expect(cleanup?.read()).toBeUndefined();
    expect(() => diagnostics.collectAgentCleanupMetrics?.()).toThrow(/no longer active/);
    expect(collector?.read()).toBeUndefined();
    expect(() => diagnostics.collectAgentRunRegistryMetrics?.()).toThrow(/no longer active/);
  } finally {
    lease.revoke();
  }
});
