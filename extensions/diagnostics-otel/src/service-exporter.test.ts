import { subscribe, unsubscribe } from "node:diagnostics_channel";
import dns from "node:dns";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { resolveOtelHttpAgentOptions } from "./service-exporter.js";
import { installRealOtelSdkTestHarness, PRELOAD_ENV } from "./service.real-sdk.test-support.js";
import {
  clearOtelGlobals,
  emitRealSdkSignals,
  startOtelService,
  startOtlpReceiver,
} from "./service.test-helpers.js";

type LookupCallback = (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void;
type AnyLookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family: number,
) => void;

const realLookup = dns.lookup;

installRealOtelSdkTestHarness();

beforeEach(() => {
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    vi.stubEnv(key, "");
    vi.stubEnv(key.toLowerCase(), "");
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// An agent opens the socket, and so calls lookup, while constructing the request.
function observeHttpRequests() {
  const requests: unknown[] = [];
  const onRequest = (request: unknown) => requests.push(request);
  subscribe("http.client.request.created", onRequest);
  onTestFinished(() => {
    unsubscribe("http.client.request.created", onRequest);
  });
  return requests;
}

// Builds the trace exporter the way service.ts does for a direct (non-proxy) collector.
function createTraceExporter(url: string) {
  const httpAgentOptions = resolveOtelHttpAgentOptions({ url, signalIdentifier: "TRACES" });
  return new OTLPTraceExporter({ url, ...(httpAgentOptions ? { httpAgentOptions } : {}) });
}

function exportSpan(exporter: OTLPTraceExporter): Promise<ExportResult> {
  const spans = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] });
  provider.getTracer("collector-lookup").startSpan("export").end();
  return new Promise((resolve) => {
    exporter.export(spans.getFinishedSpans(), resolve);
  });
}

test("all three signals share one lookup of a stalled collector and resume when it answers", async () => {
  const receiver = await startOtlpReceiver();
  onTestFinished(() => receiver.close());
  const stalled: AnyLookupCallback[] = [];
  const lookup = vi.spyOn(dns, "lookup").mockImplementation(((
    _hostname: string,
    _options: unknown,
    callback: AnyLookupCallback,
  ) => {
    stalled.push(callback);
  }) as typeof dns.lookup);
  const requests = observeHttpRequests();
  clearOtelGlobals();
  process.env[PRELOAD_ENV] = "0";
  const { port } = new URL(receiver.endpoint);
  const { service, ctx } = await startOtelService({
    endpoint: `http://stalled-collector.test:${port}`,
    traces: true,
    metrics: true,
    logs: true,
  });
  await emitRealSdkSignals();

  // Stopping flushes traces, metrics and logs at once.
  const stopped = service.stop?.(ctx);
  try {
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(lookup).toHaveBeenCalledTimes(1);
  } finally {
    for (const callback of stalled) {
      realLookup("127.0.0.1", { all: true }, callback);
    }
  }
  await stopped;
  expect(receiver.requests.map((request) => request.url).toSorted()).toEqual([
    "/v1/logs",
    "/v1/metrics",
    "/v1/traces",
  ]);
});

test("concurrent exports to a hung collector name hold one bounded DNS lookup", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const lookup = vi.spyOn(dns, "lookup").mockImplementation(() => {});
  const requests = observeHttpRequests();

  const exporter = createTraceExporter("http://hung-collector.test:4318/v1/traces");
  const results = Promise.all([1, 2, 3].map(() => exportSpan(exporter)));
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  // libuv runs two getaddrinfo calls at a time; the collector must never hold both.
  expect(lookup).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(15_000);
  const failed = {
    code: ExportResultCode.FAILED,
    error: expect.objectContaining({ code: "EAI_AGAIN" }),
  };
  await expect(results).resolves.toEqual([failed, failed, failed]);
  // Retries reuse the outcome or the running lookup instead of queueing more.
  expect(lookup).toHaveBeenCalledTimes(1);
});

test("a caller timeout never frees the lookup slot, and a failed lookup recovers", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const answers: LookupCallback[] = [];
  const dnsLookup = vi.spyOn(dns, "lookup").mockImplementation(((
    _hostname: string,
    _options: unknown,
    callback: LookupCallback,
  ) => {
    answers.push(callback);
  }) as typeof dns.lookup);
  const agentOptions = resolveOtelHttpAgentOptions({
    url: "http://slow-collector.test:4318/v1/logs",
    signalIdentifier: "LOGS",
  });
  expect(agentOptions).toEqual(
    expect.objectContaining({ keepAlive: true, lookup: expect.any(Function) }),
  );
  const lookup = (options: dns.LookupOptions) =>
    new Promise((resolve) => {
      const agentLookup = typeof agentOptions === "object" ? agentOptions.lookup : undefined;
      agentLookup?.("slow-collector.test", options, (error, address, family) =>
        resolve(error ? error.code : [address, family]),
      );
    });
  const pending = (promise: Promise<unknown>) =>
    Promise.race([promise, Promise.resolve("pending")]);

  // The caller waits at most 5 s; its timeout is then reused for 5 s.
  const first = lookup({ all: true });
  await vi.advanceTimersByTimeAsync(4_999);
  await expect(pending(first)).resolves.toBe("pending");
  await vi.advanceTimersByTimeAsync(1);
  await expect(first).resolves.toBe("EAI_AGAIN");
  await expect(lookup({})).resolves.toBe("EAI_AGAIN");
  // After that window, callers wait on the getaddrinfo that is still running.
  await vi.advanceTimersByTimeAsync(5_000);
  const second = lookup({});
  expect(dnsLookup).toHaveBeenCalledTimes(1);

  // A real failure is also reused for its window; only then does a new lookup start.
  answers[0]?.(Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }), []);
  await expect(second).resolves.toBe("EAI_AGAIN");
  await expect(lookup({})).resolves.toBe("EAI_AGAIN");
  expect(dnsLookup).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5_000);
  const third = lookup({});
  expect(dnsLookup).toHaveBeenCalledTimes(2);
  answers[1]?.(null, [{ address: "192.0.2.10", family: 4 }]);
  await expect(third).resolves.toEqual(["192.0.2.10", 4]);
  await expect(lookup({ all: true })).resolves.toEqual([
    [{ address: "192.0.2.10", family: 4 }],
    undefined,
  ]);
  expect(dnsLookup).toHaveBeenCalledTimes(2);
  expect(dnsLookup).toHaveBeenCalledWith(
    "slow-collector.test",
    { all: true },
    expect.any(Function),
  );
});

test("exports to a collector name that resolves", async () => {
  const receiver = await startOtlpReceiver();
  onTestFinished(() => receiver.close());
  const lookup = vi.spyOn(dns, "lookup").mockImplementation(((
    _hostname: string,
    options: dns.LookupOptions,
    callback: AnyLookupCallback,
  ) => {
    realLookup("127.0.0.1", options, callback);
  }) as typeof dns.lookup);
  const { port } = new URL(receiver.endpoint);

  const exporter = createTraceExporter(`http://ok-collector.test:${port}/v1/traces`);
  await expect(exportSpan(exporter)).resolves.toEqual({ code: ExportResultCode.SUCCESS });
  expect(receiver.requests.map((request) => request.url)).toEqual(["/v1/traces"]);
  expect(lookup).toHaveBeenCalledWith(
    "ok-collector.test",
    expect.objectContaining({ all: true }),
    expect.any(Function),
  );
});
