import { SpanKind, trace } from "@opentelemetry/api";
import type { LogRecord } from "@opentelemetry/api-logs";
import { resourceFromAttributes } from "@opentelemetry/resources";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { describe, expect, it } from "vitest";
import {
  ControlUiTelemetryInputError,
  createControlUiTelemetryRelay,
} from "./service-control-ui-relay.js";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const ROOT_SPAN_ID = "00f067aa0ba902b7";
const CHILD_SPAN_ID = "b7ad6b7169203331";

function boundRelay(withLogs = true, captureContent = false) {
  const spans: ReadableSpan[] = [];
  const logs: LogRecord[] = [];
  const relay = createControlUiTelemetryRelay();
  const sink = {
    resource: resourceFromAttributes({ "service.name": "openclaw-control-ui" }),
    captureContent,
    exportSpan: (span: ReadableSpan) => spans.push(span),
    ...(withLogs ? { emitLog: (record: LogRecord) => logs.push(record) } : {}),
  };
  relay.bind(sink);
  return { relay, spans, logs, sink };
}

function otlpSpan(overrides: Record<string, unknown> = {}) {
  return {
    traceId: TRACE_ID,
    spanId: CHILD_SPAN_ID,
    parentSpanId: ROOT_SPAN_ID,
    name: "gateway.rpc sessions.list",
    kind: 3,
    startTimeUnixNano: "1766050000000000000",
    endTimeUnixNano: "1766050000250000000",
    status: { code: 2 },
    attributes: [
      { key: "rpc.method", value: { stringValue: "sessions.list" } },
      {
        key: "http.url",
        value: {
          stringValue:
            "https://gw.example.test/api/sessions/agent:main:telegram:123/history?token=secret#t=1",
        },
      },
      { key: "http.status_code", value: { intValue: 200 } },
      { key: "bad key!", value: { stringValue: "dropped" } },
      { key: "openclaw.sessionKey", value: { stringValue: "agent:main:main" } },
    ],
    ...overrides,
  };
}

function faroBody(spans: unknown[], extra: Record<string, unknown> = {}) {
  return {
    meta: {
      session: { id: "faro-session-1" },
      app: { version: "2026.12.18" },
      page: { url: "https://gw.example.test/chat/main/standup?token=secret" },
    },
    traces: {
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [{ scope: { name: "openclaw-control-ui" }, spans }],
        },
      ],
    },
    ...extra,
  };
}

describe("Control UI telemetry relay", () => {
  it("exports sanitized browser spans with their parent through the bound processor", () => {
    const { relay, spans } = boundRelay();
    const result = relay.relay(
      faroBody([
        otlpSpan(),
        otlpSpan({ spanId: "0000000000000000" }),
        otlpSpan({ traceId: "not-hex", spanId: "1111111111111111" }),
      ]),
    );

    expect(result).toEqual({ spans: 1, logs: 0 });
    const [span] = spans;
    expect(span?.name).toBe("gateway.rpc sessions.list");
    expect(span?.kind).toBe(SpanKind.CLIENT);
    expect(span?.spanContext()).toMatchObject({ traceId: TRACE_ID, spanId: CHILD_SPAN_ID });
    expect(span?.parentSpanContext).toMatchObject({ traceId: TRACE_ID, spanId: ROOT_SPAN_ID });
    expect(span?.duration).toEqual([0, 250_000_000]);
    expect(span?.status.code).toBe(2);
    expect(span?.resource.attributes["service.name"]).toBe("openclaw-control-ui");
    expect(span?.attributes).toEqual({
      "rpc.method": "sessions.list",
      "http.url": "https://gw.example.test/api/sessions/:id/:id",
      "http.status_code": 200,
    });
  });

  it.each([
    ["withholds the exception message without captureContent", false, "TypeError"],
    ["keeps the exception message with captureContent", true, "TypeError: x is undefined"],
  ])("maps browser errors to trace-linked records and %s", (_case, captureContent, body) => {
    const { relay, logs } = boundRelay(true, captureContent);
    relay.relay(
      faroBody([], {
        exceptions: [
          {
            type: "TypeError",
            value: "x is undefined",
            timestamp: "2026-12-18T10:00:00.000Z",
            stacktrace: {
              frames: [
                {
                  function: "send",
                  filename: "https://gw.example.test/assets/chat-1a2b.js?x=1",
                  lineno: 4,
                  colno: 9,
                },
              ],
            },
            trace: { trace_id: TRACE_ID, span_id: CHILD_SPAN_ID },
          },
        ],
        measurements: [
          { type: "web-vitals", values: { lcp: 812.5 }, timestamp: "2026-12-18T10:00:01.000Z" },
        ],
      }),
    );

    expect(logs).toHaveLength(2);
    const [error, vitals] = logs;
    expect(error?.severityText).toBe("ERROR");
    expect(error?.body).toBe(body);
    expect(error?.attributes?.["exception.message"]).toBe(
      captureContent ? "x is undefined" : undefined,
    );
    expect(error?.attributes).toMatchObject({
      "openclaw.source": "control-ui",
      "session.id": "faro-session-1",
      "page.url": "https://gw.example.test/chat/main/:id",
      "exception.stacktrace": "at send (https://gw.example.test/assets/:id:4:9)",
    });
    expect(error?.context && trace.getSpanContext(error.context)).toMatchObject({
      traceId: TRACE_ID,
      spanId: CHILD_SPAN_ID,
    });
    expect(vitals?.attributes).toMatchObject({ "web-vitals.lcp": 812.5 });
    expect(vitals?.context).toBeUndefined();
  });

  it.each([false, true])(
    "applies captureContent=%s to span and span-event exception messages",
    (captureContent) => {
      const { relay, spans } = boundRelay(false, captureContent);
      const message = { key: "exception.message", value: { stringValue: "quoted prompt" } };
      relay.relay(
        faroBody([
          otlpSpan({
            attributes: [message],
            events: [
              {
                name: "exception",
                timeUnixNano: "1766050000100000000",
                attributes: [message, { key: "exception.type", value: { stringValue: "Error" } }],
              },
            ],
          }),
        ]),
      );
      const expected = captureContent ? "quoted prompt" : undefined;
      expect(spans[0]?.attributes["exception.message"]).toBe(expected);
      expect(spans[0]?.events[0]?.attributes).toEqual({
        "exception.type": "Error",
        ...(captureContent ? { "exception.message": "quoted prompt" } : {}),
      });
    },
  );

  it("refuses oversized batches before exporting any of them", () => {
    const { relay, spans } = boundRelay();
    const many = Array.from({ length: 513 }, (_, index) =>
      otlpSpan({ spanId: (index + 1).toString(16).padStart(16, "0") }),
    );
    expect(() => relay.relay(faroBody(many))).toThrow(ControlUiTelemetryInputError);
    expect(spans).toEqual([]);
  });

  it("drops everything once a started service unbinds", async () => {
    const { relay, spans, sink } = boundRelay();
    await relay.starting(async () => relay.bind(sink));
    relay.bind(undefined);
    expect(relay.accepting).toBe(false);
    expect(relay.relay(faroBody([otlpSpan()]))).toEqual({ spans: 0, logs: 0 });
    relay.bind(sink);
    expect(spans).toEqual([]);
  });

  it("holds batches while the service starts and exports them once it binds", async () => {
    const relay = createControlUiTelemetryRelay();
    const exported: ReadableSpan[] = [];
    let dropped = await relay.starting(async () => {
      expect(relay.accepting).toBe(true);
      for (let batch = 0; batch < 17; batch += 1) {
        expect(relay.relay(faroBody([otlpSpan()]))).toEqual({ spans: 0, logs: 0 });
      }
      relay.bind({
        resource: resourceFromAttributes({ "service.name": "openclaw-control-ui" }),
        captureContent: false,
        exportSpan: (span) => exported.push(span),
      });
    });
    expect({ exported: exported.length, dropped }).toEqual({ exported: 16, dropped: 1 });

    relay.bind(undefined);
    dropped = await relay.starting(async () => {
      relay.relay(faroBody([otlpSpan()]));
    });
    expect({ accepting: relay.accepting, exported: exported.length, dropped }).toEqual({
      accepting: false,
      exported: 16,
      dropped: 0,
    });
  });
});
