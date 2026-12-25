/* @vitest-environment jsdom */
import { faro, type OTELApi } from "@grafana/faro-web-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captureChatSend,
  traceChatReply,
  traceGatewayRequest,
} from "../api/gateway-request-trace.ts";
import { startBrowserTelemetry } from "./browser-telemetry.runtime.ts";
import type { ApplicationGateway } from "./gateway.ts";

// mock-isolation: Keep SDK transport setup separate from the public interaction-tracing contract.
vi.mock("@grafana/faro-web-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@grafana/faro-web-sdk")>();
  return {
    ...actual,
    initializeFaro: vi.fn(),
    faro: {
      api: { getOTEL: vi.fn() },
      pause: vi.fn(),
      instrumentations: { instrumentations: [], remove: vi.fn() },
    },
  };
});

type FakeSpan = {
  name: string;
  startTime?: number;
  endTime?: number;
  ended: number;
  parent?: unknown;
  attributes: Record<string, unknown>;
};

function fakeOtel() {
  const spans: FakeSpan[] = [];
  const tracer = {
    startSpan: (name: string, options: { startTime?: number }, parent?: unknown) => {
      const span: FakeSpan = {
        name,
        startTime: options.startTime,
        ended: 0,
        parent,
        attributes: {},
      };
      spans.push(span);
      return {
        end: (endTime?: number) => {
          span.ended += 1;
          span.endTime = endTime;
        },
        setAttributes: (attributes: Record<string, unknown>) =>
          Object.assign(span.attributes, attributes),
        isRecording: () => true,
        spanContext: () => ({ traceId: "t", spanId: span.name }),
      };
    },
  };
  const api = {
    trace: {
      getTracer: () => tracer,
      setSpan: (_context: unknown, span: unknown) => ({ parent: span }),
    },
    context: { active: () => ({}) },
  };
  return {
    spans,
    otel: () => api as unknown as OTELApi,
  };
}

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) {
    stop();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function track() {
  vi.useFakeTimers();
  const otel = fakeOtel();
  vi.mocked(faro.api.getOTEL).mockImplementation(otel.otel);
  const gateway = {
    snapshot: { phase: "connected", client: { request: async () => {} } },
    subscribe: () => () => {},
  } as unknown as ApplicationGateway;
  const stop = startBrowserTelemetry({
    gateway,
    basePath: "",
    sampleRate: 1,
    appVersion: null,
    onTracingOff: () => {},
  });
  stops.push(stop);
  let requestId = 0;
  const beginRequest = (method = "sessions.list") => {
    const timing = {
      id: String(++requestId),
      method,
      startedAtMs: Date.now(),
    };
    const trace = traceGatewayRequest(method);
    if (!trace) {
      throw new Error("Expected request tracing to be installed");
    }
    return {
      context: otel.spans.at(-1)?.parent,
      release: () => {
        const endedAtMs = Date.now();
        trace.end({
          ...timing,
          endedAtMs,
          durationMs: endedAtMs - timing.startedAtMs,
          ok: true,
        });
      },
    };
  };
  return { ...otel, beginRequest, stop };
}

describe("Control UI interaction tracker", () => {
  it.each([200, 400])(
    "keeps request timing when an unused reservation is released at %s ms",
    (releaseAt) => {
      const { spans, beginRequest } = track();
      const startedAt = Date.now();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      const releaseSubmission = captureChatSend("unused-send");
      const request = beginRequest();
      vi.advanceTimersByTime(50);
      request.release();
      vi.advanceTimersByTime(releaseAt - 50);
      releaseSubmission?.();
      vi.advanceTimersByTime(150);
      const background = beginRequest();
      expect(background.context).toBeUndefined();
      background.release();
      expect(spans.find(({ name }) => name === "ui.keydown")).toMatchObject({
        ended: 1,
        endTime: startedAt + 50,
      });
    },
  );

  it("refreshes the current admission window when a reserved send starts", () => {
    const { beginRequest } = track();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const releaseSubmission = captureChatSend("prompt-send");
    vi.advanceTimersByTime(200);
    traceChatReply("prompt-send", "sent");
    const send = beginRequest("chat.send");
    vi.advanceTimersByTime(100);
    const following = beginRequest();
    expect(following.context).toBe(send.context);
    expect(following.context).toBeDefined();
    releaseSubmission?.();
    following.release();
    send.release();
  });

  it("keeps a delayed Send on its submitting interaction without changing ambient requests", () => {
    const { spans, beginRequest } = track();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const releaseSubmission = captureChatSend("delayed-send");
    expect(releaseSubmission).toBeDefined();
    vi.advanceTimersByTime(750);

    const background = beginRequest();
    expect(background.context).toBeUndefined();
    background.release();
    document.body.appendChild(document.createElement("button")).click();
    const newer = beginRequest();
    const releaseDuplicate = captureChatSend("delayed-send");
    releaseDuplicate?.();

    traceChatReply("delayed-send", "sent");
    const send = beginRequest("chat.send");
    const reply = spans.find(({ name }) => name === "ui.chat.reply");
    expect(send.context).toBeDefined();
    expect(send.context).toBe(reply?.parent);
    expect(send.context).not.toBe(newer.context);
    expect(spans.filter(({ name }) => name === "ui.keydown")).toHaveLength(1);

    releaseSubmission?.();
    send.release();
    newer.release();
    vi.advanceTimersByTime(300);
    expect(spans.find(({ name }) => name === "ui.keydown")?.ended).toBe(1);
  });

  it.each(["released", "expired", "stopped"])(
    "does not export an unused or %s Send reservation",
    (outcome) => {
      const { spans, beginRequest, stop } = track();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      const releaseSubmission = captureChatSend("unused-send");
      expect(releaseSubmission).toBeDefined();
      if (outcome === "released") {
        releaseSubmission?.();
        vi.advanceTimersByTime(750);
      } else if (outcome === "expired") {
        vi.advanceTimersByTime(10_000);
      } else {
        document.body.appendChild(document.createElement("button")).click();
        stop();
      }
      traceChatReply("unused-send", "sent");
      if (outcome !== "stopped") {
        beginRequest("chat.send").release();
        expect(spans.find(({ name }) => name === "ui.chat.reply")?.parent).toBeUndefined();
      }
      releaseSubmission?.();
      expect(spans.filter(({ name }) => name === "ui.keydown")).toEqual([]);
      stop();
    },
  );

  it("parents requests started by a click and ends the click span at the last request", () => {
    const { spans, beginRequest } = track();
    const button = document.body.appendChild(document.createElement("button"));
    button.click();

    const first = beginRequest();
    vi.advanceTimersByTime(100);
    const second = beginRequest();
    expect(first.context).toBeDefined();
    expect(second.context).toBe(first.context);
    expect(spans.map(({ name }) => name)).toEqual([
      "ui.click",
      "gateway.rpc sessions.list",
      "gateway.rpc sessions.list",
    ]);

    vi.advanceTimersByTime(400);
    first.release();
    vi.advanceTimersByTime(300);
    second.release();
    const lastEnd = Date.now();
    vi.advanceTimersByTime(300);
    expect(spans[0]).toMatchObject({ ended: 1, endTime: lastEnd });
    expect(beginRequest().context).toBeUndefined();
  });

  it("stops admitting requests one idle window after the click while a slow request runs", () => {
    const { spans, beginRequest } = track();
    document.body.appendChild(document.createElement("button")).click();
    const slow = beginRequest();
    expect(slow.context).toBeDefined();

    vi.advanceTimersByTime(2_000);
    const refresh = beginRequest();
    expect(refresh.context).toBeUndefined();
    refresh.release();
    slow.release();
    const slowEnd = Date.now();
    vi.advanceTimersByTime(300);
    expect(spans[0]).toMatchObject({ name: "ui.click", ended: 1, endTime: slowEnd });
  });

  it("ends a click at the cap while its request is still open, once", () => {
    const { spans, beginRequest } = track();
    document.body.appendChild(document.createElement("button")).click();
    const request = beginRequest();
    const startTime = Date.now();

    vi.advanceTimersByTime(10_000);
    expect(spans[0]).toMatchObject({ ended: 1, endTime: startTime + 10_000 });
    vi.advanceTimersByTime(5_000);
    request.release();
    vi.advanceTimersByTime(300);
    expect(spans[0]).toMatchObject({ ended: 1, endTime: startTime + 10_000 });
  });

  it.each(["click", "submit", "keydown"])(
    "captures %s before the target and releases it on stop",
    (type) => {
      const { beginRequest, spans, stop } = track();
      const target = document.body;
      const fire = () =>
        target.dispatchEvent(
          type === "keydown" ? new KeyboardEvent(type, { key: "Enter" }) : new Event(type),
        );
      fire();
      const request = beginRequest();
      expect(request.context).toBeDefined();
      request.release();
      stop();
      fire();
      expect(traceGatewayRequest("sessions.list")).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      expect(spans.filter(({ name }) => name.startsWith("ui."))).toMatchObject([
        { name: `ui.${type}`, ended: 1 },
      ]);
    },
  );

  it("exports nothing for clicks and keys that start no request", () => {
    const { spans, beginRequest } = track();
    document.body.click();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    vi.advanceTimersByTime(300);
    expect(beginRequest().context).toBeUndefined();
    expect(spans.filter(({ name }) => name.startsWith("ui."))).toEqual([]);
  });

  it("extends a click over the long tasks that render its result", () => {
    const pending: PerformanceEntry[] = [];
    vi.stubGlobal(
      "PerformanceObserver",
      class {
        static supportedEntryTypes = ["longtask"];
        observe() {}
        disconnect() {}
        takeRecords = () => pending.splice(0);
      },
    );
    const longTask = (startTime: number, duration: number) =>
      pending.push({ startTime: startTime - performance.timeOrigin, duration } as PerformanceEntry);
    const { spans, beginRequest } = track();
    longTask(Date.now() - 500, 100);
    document.body.appendChild(document.createElement("button")).click();
    const request = beginRequest();
    vi.advanceTimersByTime(400);
    request.release();
    const responseEnd = Date.now();
    longTask(responseEnd + 10, 120);
    longTask(responseEnd + 140, 60);
    longTask(responseEnd + 400, 150);
    vi.advanceTimersByTime(300);

    expect(spans[0]).toMatchObject({
      name: "ui.click",
      ended: 1,
      endTime: responseEnd + 200,
      attributes: {
        "ui.longtask.count": 2,
        "ui.longtask.total_ms": 180,
        "ui.longtask.max_ms": 120,
      },
    });
  });
});
