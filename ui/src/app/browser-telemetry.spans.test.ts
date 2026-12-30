/* @vitest-environment jsdom */
import { faro } from "@grafana/faro-web-sdk";
import { GatewayPayloadLimitError } from "@openclaw/gateway-client/browser";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { traceChatReply, traceGatewayRequest } from "../api/gateway-request-trace.ts";
import { startBrowserTelemetry } from "./browser-telemetry.runtime.ts";
import { BROWSER_TELEMETRY_EXPORT_METHOD } from "./browser-telemetry.ts";
import type { ApplicationGateway, ApplicationGatewaySnapshot } from "./gateway.ts";

type ExportedSpan = {
  name: string;
  spanId: string;
  parentSpanId?: string;
  status?: { code?: number };
  events?: Array<{ name: string }>;
  attributes: Record<string, unknown>;
};

type TraceBatch = {
  meta?: { page?: { url?: string } };
  events?: Array<{ name?: string; attributes?: Record<string, string> }>;
  exceptions?: unknown[];
  traces?: {
    resourceSpans?: Array<{
      scopeSpans?: Array<{
        spans?: Array<
          Omit<ExportedSpan, "attributes"> & {
            attributes?: Array<{ key: string; value: Record<string, unknown> }>;
          }
        >;
      }>;
    }>;
  };
};

afterEach(() => {
  vi.useRealTimers();
});

function settle(trace: ReturnType<typeof traceGatewayRequest>, ok: boolean, errorCode?: string) {
  trace?.end({
    id: "1",
    method: "test",
    ok,
    durationMs: 0,
    startedAtMs: 0,
    endedAtMs: 0,
    errorCode,
  });
}

it("exports the chat reply wait, aborts without error status and each reconnect", async () => {
  vi.useFakeTimers();
  const batches: TraceBatch[] = [];
  let exportBatch = async (batch: TraceBatch) => {
    batches.push(batch);
  };
  const listeners = new Set<() => void>();
  let snapshot = {
    phase: "connected",
    client: { request: async (_method: string, batch: TraceBatch) => exportBatch(batch) },
    hello: {
      features: { methods: [BROWSER_TELEMETRY_EXPORT_METHOD] },
      auth: { role: "operator", scopes: ["operator.write"] },
    },
    lastErrorCode: null,
  } as unknown as ApplicationGatewaySnapshot;
  const publish = (patch: Partial<ApplicationGatewaySnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) {
      listener();
    }
  };
  const gateway = {
    get snapshot() {
      return snapshot;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as ApplicationGateway;
  const stop = startBrowserTelemetry({
    gateway,
    basePath: "",
    sampleRate: 1,
    appVersion: null,
    onTracingOff: () => {},
  });

  try {
    document.body.appendChild(document.createElement("button")).click();
    traceChatReply("run-1", "sent");
    const send = traceGatewayRequest("chat.send");
    const probe = traceGatewayRequest("health.ping");
    const history = traceGatewayRequest("chat.history");
    vi.advanceTimersByTime(40);
    settle(send, true);
    traceChatReply("run-1", "accepted");
    settle(probe, false, "CLIENT_ABORTED");
    settle(history, false, "CLIENT_TIMEOUT");
    vi.advanceTimersByTime(2_000);
    traceChatReply("run-1", "delta");
    traceChatReply("run-1", "final");
    traceChatReply("run-2", "sent");
    settle(traceGatewayRequest("chat.send"), true);
    traceChatReply("run-3", "sent");
    settle(traceGatewayRequest("chat.send"), false, "CLIENT_ABORTED");
    traceChatReply("run-3", "error");

    publish({ phase: "reconnecting" });
    publish({ reconnectAt: 1_000, lastErrorCode: "GATEWAY_BUSY" });
    publish({ reconnectAt: undefined });
    publish({ reconnectAt: 2_000 });
    // A restarted Gateway advertises the relay after hello; records raised meanwhile wait.
    const { hello } = snapshot;
    publish({
      phase: "connected",
      reconnectAt: undefined,
      lastErrorCode: null,
      hello: hello && { ...hello, features: { ...hello.features, methods: [] } },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    for (let event = 0; event < 120; event += 1) {
      faro.api.pushEvent("waiting", { index: String(event) });
    }
    const otherPage = { page: { url: "https://example.test/settings" } };
    faro.metas.add(otherPage);
    faro.api.pushEvent("other-route");
    faro.metas.remove(otherPage);
    await vi.advanceTimersByTimeAsync(1_000);
    const beforeReconnect = batches.length;
    publish({ hello });
    await vi.advanceTimersByTimeAsync(121_000);
    publish({});
    await vi.advanceTimersByTimeAsync(1_500);
    const replayed = batches.slice(beforeReconnect);
    const waitingBatches = replayed.filter((batch) =>
      batch.events?.some((event) => event.name === "waiting"),
    );
    expect(waitingBatches).toHaveLength(3);
    const waitingEvents = waitingBatches
      .flatMap((batch) => batch.events ?? [])
      .filter((event) => event.name === "waiting");
    expect(waitingEvents.map((event) => event.attributes?.index)).toEqual(
      Array.from({ length: 120 }, (_, index) => String(index)),
    );
    for (const batch of waitingBatches) {
      expect(batch.traces).toBeUndefined();
      expect(batch.events?.length).toBeLessThanOrEqual(50);
    }
    expect(
      replayed.find((batch) => batch.events?.some((event) => event.name === "other-route")),
    ).toMatchObject({
      meta: otherPage,
    });

    const offlineHello = hello && { ...hello, features: { ...hello.features, methods: [] } };
    publish({ hello: offlineHello });
    for (let event = 0; event < 200; event += 1) {
      faro.api.pushEvent("retry", { index: String(event) });
    }
    const exportGate = createDeferred();
    let heldExport = false;
    exportBatch = async () => {
      heldExport = true;
      await exportGate.promise;
    };
    publish({ hello });
    await vi.advanceTimersByTimeAsync(0);
    expect(heldExport).toBe(true);
    publish({ hello: offlineHello });
    for (let event = 200; event < 249; event += 1) {
      faro.api.pushEvent("retry", { index: String(event) });
    }
    exportGate.reject(new Error("fixture inflight disconnect"));
    await vi.advanceTimersByTimeAsync(0);
    const beforeRetry = batches.length;
    exportBatch = async (batch) => {
      batches.push(batch);
    };
    publish({ hello });
    await vi.advanceTimersByTimeAsync(0);
    expect(
      batches
        .slice(beforeRetry)
        .flatMap((batch) => batch.events ?? [])
        .filter((event) => event.name === "retry")
        .map((event) => event.attributes?.index),
    ).toEqual(Array.from({ length: 200 }, (_, index) => String(index + 49)));

    publish({ hello: offlineHello });
    const beforeKinds = batches.length;
    faro.api.pushEvent("ordered");
    faro.api.pushError(new Error("fixture ordered error"));
    publish({ hello });
    await vi.advanceTimersByTimeAsync(0);
    const ordered = batches
      .slice(beforeKinds)
      .filter(
        (batch) =>
          batch.events?.some((event) => event.name === "ordered") || batch.exceptions?.length,
      );
    expect(
      ordered.map((batch) =>
        batch.events?.some((event) => event.name === "ordered") ? "event" : "exception",
      ),
    ).toEqual(["event", "exception"]);
    expect(ordered.every((batch) => !(batch.events?.length && batch.exceptions?.length))).toBe(
      true,
    );

    let rejectedAggregates = 0;
    exportBatch = async (batch) => {
      const bytes = new TextEncoder().encode(JSON.stringify(batch)).byteLength;
      if (bytes > 8_000) {
        rejectedAggregates += 1;
        throw new GatewayPayloadLimitError(bytes, 8_000);
      }
      batches.push(batch);
    };
    publish({ hello: offlineHello });
    const beforePayload = batches.length;
    for (let event = 0; event < 2; event += 1) {
      faro.api.pushEvent("payload", { index: String(event), fixture: "x".repeat(5_000) });
    }
    settle(traceGatewayRequest("payload.after"), true);
    await vi.advanceTimersByTimeAsync(1_000);
    publish({ hello });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rejectedAggregates).toBe(1);
    expect(
      batches
        .slice(beforePayload)
        .flatMap((batch) => batch.events ?? [])
        .filter((event) => event.name === "payload")
        .map((event) => event.attributes?.index),
    ).toEqual(["0", "1"]);
  } finally {
    stop();
  }

  const spans: ExportedSpan[] = [];
  for (const batch of batches) {
    for (const resource of batch.traces?.resourceSpans ?? []) {
      for (const scope of resource.scopeSpans ?? []) {
        for (const { attributes = [], ...span } of scope.spans ?? []) {
          spans.push(
            Object.assign(span, {
              attributes: Object.fromEntries(
                attributes.map(({ key, value }) => [key, Object.values(value)[0]]),
              ),
            }),
          );
        }
      }
    }
  }
  const named = (name: string) => spans.filter((span) => span.name === name);
  const [click] = named("ui.click");
  expect(click).toBeDefined();
  const replyWith = (outcome: string) =>
    named("ui.chat.reply").find((span) => span.attributes["ui.chat.outcome"] === outcome);
  const [reply, timedOut, cancelled] = [
    replyWith("first_output"),
    replyWith("timeout"),
    replyWith("aborted"),
  ];
  expect(reply).toMatchObject({
    parentSpanId: click!.spanId,
    attributes: { "ui.chat.outcome": "first_output" },
    events: [expect.objectContaining({ name: "accepted" })],
  });
  expect(reply!.status?.code ?? 0).toBe(0);
  expect(timedOut).toMatchObject({ attributes: { "ui.chat.outcome": "timeout" } });
  expect(named("ui.chat.reply")).toHaveLength(3);
  expect(cancelled).toMatchObject({ attributes: { "ui.chat.outcome": "aborted" } });
  expect(cancelled!.status?.code ?? 0).toBe(0);
  expect(timedOut!.parentSpanId ?? "").toBe("");
  const [, resend] = named("gateway.rpc chat.send");
  expect(resend).toMatchObject({ parentSpanId: timedOut!.spanId });

  const [aborted] = named("gateway.rpc health.ping");
  expect(aborted).toMatchObject({ attributes: { "rpc.outcome": "aborted" } });
  expect(aborted!.status?.code ?? 0).toBe(0);
  expect(aborted!.attributes["rpc.error_code"]).toBeUndefined();
  expect(named("gateway.rpc chat.history")).toMatchObject([
    { status: { code: 2 }, attributes: { "rpc.error_code": "CLIENT_TIMEOUT" } },
  ]);

  expect(named("ui.gateway.connect")).toMatchObject([
    {
      attributes: {
        "ui.gateway.reconnect": true,
        "ui.gateway.retries": 2,
        "ui.gateway.error_code": "GATEWAY_BUSY",
      },
    },
  ]);
  expect(named("ui.gateway.connect")[0]!.parentSpanId ?? "").toBe("");
  expect(named("gateway.rpc payload.after")).toHaveLength(1);
});
