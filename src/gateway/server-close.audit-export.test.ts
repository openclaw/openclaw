import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";
import { metrics } from "@opentelemetry/sdk-node";
import { expect, it, onTestFinished, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { listAuditEvents } from "../audit/audit-event-store.js";
import { messageEvent } from "../audit/audit-event-writer.test-support.js";
import * as recorder from "../audit/audit-recorder.js";
import { emitTrustedMessageAuditEvent } from "../audit/message-audit-events.js";
import { waitForDiagnosticEventsDrained } from "../infra/diagnostic-events.js";
import { sqliteWorkerOwnerProbe } from "../infra/sqlite-worker-owner-probe.test-support.js";
import type { OpenClawPluginService } from "../plugins/plugin-registration.types.js";
import {
  createRegistry,
  createServiceRegistration,
  startPluginServices,
} from "../plugins/services.test-support.js";
import * as stateWorker from "../state/openclaw-state-worker-store.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { createGatewayMetadataCloseFixture } from "./server-close.metadata.test-support.js";

it("exports settled audit rows and zero backlog when the Gateway closes", async ({ signal }) => {
  const bodies: Buffer[] = [];
  const collector = await reserveTestPortListener({
    offsets: [0],
    signal,
    createListener: () =>
      createServer((req, res) => {
        void buffer(req).then(
          (body) => {
            if (req.url === "/v1/metrics") {
              bodies.push(body);
            }
            res.writeHead(200, { "Content-Type": "application/x-protobuf" }).end();
          },
          () => res.destroy(),
        );
      }),
  });
  const gate = createEnteredGate();
  const createRecorder = recorder.createAuditEventRecorder;
  let stops = 0;
  const factory = vi.spyOn(recorder, "createAuditEventRecorder").mockImplementation((options) => {
    const owned = createRecorder(options);
    return {
      ...owned,
      stop() {
        stops++;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const stopping = owned.stop();
          vi.advanceTimersByTime(10_000);
          return stopping;
        } finally {
          vi.useRealTimers();
          gate.release();
        }
      },
    };
  });
  onTestFinished(() => factory.mockRestore());
  const fixture = await createGatewayMetadataCloseFixture("gateway-audit-close");
  try {
    fixture.config.logging = { audit: { messages: "all" } };
    fixture.config.diagnostics = {
      enabled: true,
      otel: {
        enabled: true,
        traces: false,
        logs: false,
        metrics: true,
        metricsEndpoint: `http://127.0.0.1:${collector.claim.port}/v1/metrics`,
        flushIntervalMs: 3_600_000,
      },
    };
    const { server, kernel } = await fixture.startServer();
    const { createDiagnosticsOtelService } = await loadBundledPluginFacade<{
      createDiagnosticsOtelService: () => OpenClawPluginService;
    }>({ pluginId: "diagnostics-otel", artifactBasename: "runtime-api.ts" });
    const registry = createRegistry(
      [createDiagnosticsOtelService()],
      "diagnostics-otel",
      "bundled",
    );
    const finish = vi.fn(() =>
      emitTrustedMessageAuditEvent(messageEvent("message.outbound.finished")),
    );
    registry.services.push(
      createServiceRegistration({ id: "closing-producer", start() {}, stop: finish }),
    );
    await startPluginServices({
      registry,
      config: fixture.config,
      scheduler: kernel.scheduler,
      onHandle: kernel.kernel.pluginRuntimeGeneration.setServices,
      throwOnStartError: true,
    });
    const worker = sqliteWorkerOwnerProbe.command(stateWorker, async (command, options, scope) => {
      if (command.type === "audit.writer.process") {
        await gate.hold();
      }
      return scope.execute(command, options);
    });
    onTestFinished(() => worker.mockRestore());
    emitTrustedMessageAuditEvent(messageEvent("message.outbound.queued"));
    await withinTest(gate.entered, signal);
    await waitForDiagnosticEventsDrained();
    using collect = vi.spyOn(metrics.PeriodicExportingMetricReader.prototype, "collect");
    const close = server.close({ reason: "audit close test", exitAfterClose: true });
    expect(server.close()).toBe(close);
    await close;
    expect(finish).toHaveBeenCalledOnce();
    expect(stops).toBe(1);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.includes("openclaw.audit.writer.rows")).toBe(true);
    const result = collect.mock.results.at(-1);
    const last = result?.type === "return" ? await result.value : undefined;
    const points = last?.resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics) ?? [];
    const point = (name: string, outcome?: string) =>
      points
        .find((metric) => metric.descriptor.name === `openclaw.audit.${name}`)
        ?.dataPoints.find((p) => p.attributes.outcome === outcome)?.value;
    expect({
      accepted: point("writer.rows", "accepted"),
      acknowledged: point("writer.rows", "acknowledged"),
      shutdown: point("writer.rows", "shutdown"),
      pending: point("writer.pending_rows"),
      inFlight: point("writer.in_flight_rows"),
      writers: point("writers"),
    }).toEqual({ accepted: 2, acknowledged: 1, shutdown: 1, pending: 0, inFlight: 0, writers: 0 });
  } finally {
    gate.release();
    await fixture.cleanup();
    await collector.releaseListener();
    await collector.claim.release();
  }
});

it("retains an ordinary service's terminal audit record during Gateway shutdown", async () => {
  const fixture = await createGatewayMetadataCloseFixture("closing-service-audit");
  try {
    fixture.config.logging = { audit: { messages: "all" } };
    const { server, kernel } = await fixture.startServer();
    const stop = vi.fn(() =>
      emitTrustedMessageAuditEvent(messageEvent("message.outbound.finished")),
    );
    await startPluginServices({
      registry: createRegistry([{ id: "closing-producer", start() {}, stop }]),
      config: fixture.config,
      scheduler: kernel.scheduler,
      onHandle: kernel.kernel.pluginRuntimeGeneration.setServices,
      throwOnStartError: true,
    });
    await server.close({ reason: "ordinary service shutdown", exitAfterClose: true });
    expect(stop).toHaveBeenCalledOnce();
    const rows = await listAuditEvents({
      database: { env: fixture.state.env },
      limit: 10,
      filters: { includeMessages: true },
    });
    expect(rows.events.map((row) => row.action)).toContain("message.outbound.finished");
  } finally {
    await fixture.cleanup();
  }
});
