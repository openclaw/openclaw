import { afterEach, describe, expect, test, vi } from "vitest";
import { createOtlpShutdownController } from "./service-exporter-shutdown.js";

type MockExportResponse =
  | { status: "success"; data?: Uint8Array }
  | { status: "failure"; error: Error }
  | { status: "retryable"; error?: Error; retryInMillis?: number };

type MockTransport = {
  send: ReturnType<
    typeof vi.fn<(data: Uint8Array, timeoutMillis: number) => Promise<MockExportResponse>>
  >;
  shutdown: ReturnType<typeof vi.fn<() => void>>;
  _utils?: { agent?: { destroy: ReturnType<typeof vi.fn<() => void>> } } | null;
};

function createMockExporter(innerTransport: MockTransport) {
  const retryingTransport = {
    _transport: innerTransport,
    send: vi.fn(),
    shutdown: vi.fn(),
  };
  return {
    _delegate: {
      _transport: retryingTransport as {
        send(data: Uint8Array, timeoutMillis: number): Promise<MockExportResponse>;
        shutdown(): void;
      },
    },
  };
}

function getWrappedTransport(exporter: ReturnType<typeof createMockExporter>) {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Mirror @opentelemetry/otlp-exporter-base@0.223.0's delegate._transport shape in unit tests.
  return exporter._delegate._transport;
}

function createInnerTransport(
  sendImpl: (data: Uint8Array, timeoutMillis: number) => Promise<MockExportResponse>,
): { innerTransport: MockTransport; destroyAgent: ReturnType<typeof vi.fn<() => void>> } {
  const destroyAgent = vi.fn<() => void>();
  const innerTransport: MockTransport = {
    send: vi.fn(sendImpl),
    shutdown: vi.fn(),
    _utils: { agent: { destroy: destroyAgent } },
  };
  return { innerTransport, destroyAgent };
}

describe("createOtlpShutdownController", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("preserves normal runtime retries before shutdown", async () => {
    vi.useFakeTimers();
    const controller = createOtlpShutdownController();
    let attempt = 0;
    const { innerTransport } = createInnerTransport(async () => {
      attempt += 1;
      if (attempt < 3) {
        return { status: "retryable", error: new Error("ECONNREFUSED") };
      }
      return { status: "success" };
    });
    const exporter = controller.attach(createMockExporter(innerTransport));

    const pending = getWrappedTransport(exporter).send(new Uint8Array([1]), 10_000);
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(pending).resolves.toEqual({ status: "success" });
    expect(innerTransport.send).toHaveBeenCalledTimes(3);
    expect(innerTransport.send).toHaveBeenNthCalledWith(1, expect.any(Uint8Array), 10_000);
    controller.dispose();
  });

  test("preserves pinned SDK pre-wait retry timeout for Retry-After before shutdown", async () => {
    vi.useFakeTimers();
    const controller = createOtlpShutdownController();
    let attempt = 0;
    const { innerTransport } = createInnerTransport(async (_data, timeoutMillis) => {
      attempt += 1;
      if (attempt === 1) {
        return { status: "retryable", retryInMillis: 1_000 };
      }
      // Simulate a response arriving 9,500 ms into attempt 2 (succeeds under 10,000 ms,
      // would time out if Retry-After wait had been subtracted down to 9,000 ms).
      return await new Promise<MockExportResponse>((resolve) => {
        if (timeoutMillis <= 9_500) {
          setTimeout(
            () => resolve({ status: "retryable", error: new Error("Request timed out") }),
            timeoutMillis,
          );
          return;
        }
        setTimeout(() => resolve({ status: "success" }), 9_500);
      });
    });
    const exporter = controller.attach(createMockExporter(innerTransport));

    const pending = getWrappedTransport(exporter).send(new Uint8Array([1]), 10_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(innerTransport.send).toHaveBeenCalledTimes(2);
    expect(innerTransport.send).toHaveBeenNthCalledWith(2, expect.any(Uint8Array), 10_000);

    await vi.advanceTimersByTimeAsync(9_500);
    await expect(pending).resolves.toEqual({ status: "success" });
    controller.dispose();
  });

  test("passes remaining pre-wait timeout after a slow initial attempt before shutdown", async () => {
    vi.useFakeTimers();
    const controller = createOtlpShutdownController();
    let attempt = 0;
    const { innerTransport } = createInnerTransport(async () => {
      attempt += 1;
      if (attempt === 1) {
        return await new Promise<MockExportResponse>((resolve) => {
          setTimeout(() => resolve({ status: "retryable", retryInMillis: 1_000 }), 250);
        });
      }
      return { status: "success" };
    });
    const exporter = controller.attach(createMockExporter(innerTransport));

    const pending = getWrappedTransport(exporter).send(new Uint8Array([1]), 10_000);
    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(pending).resolves.toEqual({ status: "success" });
    expect(innerTransport.send).toHaveBeenNthCalledWith(2, expect.any(Uint8Array), 9_750);
    controller.dispose();
  });

  test("cancels an in-flight retry backoff timer immediately when shutdown begins", async () => {
    vi.useFakeTimers();
    const controller = createOtlpShutdownController();
    const refusedError = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const { innerTransport, destroyAgent } = createInnerTransport(async () => ({
      status: "retryable",
      error: refusedError,
    }));
    const exporter = controller.attach(createMockExporter(innerTransport));

    const pending = getWrappedTransport(exporter).send(new Uint8Array([1]), 10_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(innerTransport.send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    controller.beginShutdown();
    await expect(pending).resolves.toEqual({ status: "retryable", error: refusedError });
    expect(innerTransport.send).toHaveBeenCalledTimes(1);

    controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(destroyAgent).toHaveBeenCalledTimes(1);
  });

  test("cancels a delayed Retry-After wait immediately when shutdown begins", async () => {
    vi.useFakeTimers();
    const controller = createOtlpShutdownController();
    const { innerTransport } = createInnerTransport(async () => ({
      status: "retryable",
      retryInMillis: 1_000,
    }));
    const exporter = controller.attach(createMockExporter(innerTransport));

    const pending = getWrappedTransport(exporter).send(new Uint8Array([1]), 10_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(innerTransport.send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    controller.beginShutdown();
    await expect(pending).resolves.toEqual({ status: "retryable", retryInMillis: 1_000 });
    expect(innerTransport.send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    controller.dispose();
  });

  test("preserves healthy multi-second flushes during shutdown without destroying the agent", async () => {
    vi.useFakeTimers();
    const controller = createOtlpShutdownController();
    let resolveFlush!: (response: MockExportResponse) => void;
    const { innerTransport, destroyAgent } = createInnerTransport(
      () =>
        new Promise<MockExportResponse>((resolve) => {
          resolveFlush = resolve;
        }),
    );
    const exporter = controller.attach(createMockExporter(innerTransport));

    controller.beginShutdown();
    const flush = getWrappedTransport(exporter).send(new Uint8Array([1]), 10_000);
    expect(innerTransport.send).toHaveBeenNthCalledWith(1, expect.any(Uint8Array), 10_000);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(destroyAgent).not.toHaveBeenCalled();
    resolveFlush({ status: "success" });
    await expect(flush).resolves.toEqual({ status: "success" });

    controller.dispose();
    expect(destroyAgent).toHaveBeenCalledTimes(1);
  });

  test("destroys a stalled transport on dispose and rejects later sends", async () => {
    vi.useFakeTimers();
    const controller = createOtlpShutdownController();
    let resolveStalled!: (response: MockExportResponse) => void;
    const destroyAgent = vi.fn<() => void>(() => {
      resolveStalled({
        status: "retryable",
        error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      });
    });
    const innerTransport: MockTransport = {
      send: vi.fn(
        () =>
          new Promise<MockExportResponse>((resolve) => {
            resolveStalled = resolve;
          }),
      ),
      shutdown: vi.fn(),
      _utils: { agent: { destroy: destroyAgent } },
    };
    const exporter = controller.attach(createMockExporter(innerTransport));

    const inFlight = getWrappedTransport(exporter).send(new Uint8Array([1]), 10_000);
    controller.beginShutdown();

    await vi.advanceTimersByTimeAsync(3_000);
    expect(destroyAgent).not.toHaveBeenCalled();

    controller.dispose();
    expect(destroyAgent).toHaveBeenCalledTimes(1);
    await expect(inFlight).resolves.toMatchObject({ status: "retryable" });

    // Subsequent sends after disposal must fail immediately without touching the socket.
    await expect(
      getWrappedTransport(exporter).send(new Uint8Array([2]), 10_000),
    ).resolves.toMatchObject({
      status: "failure",
      error: expect.objectContaining({ message: "OTLP exporter transport shut down" }),
    });
    expect(innerTransport.send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("preserves exporter-configured timeouts during shutdown without capping at 2s", async () => {
    vi.useFakeTimers();
    const controller = createOtlpShutdownController();
    const { innerTransport } = createInnerTransport(async () => ({ status: "success" }));
    const exporter = controller.attach(createMockExporter(innerTransport));

    controller.beginShutdown();
    await getWrappedTransport(exporter).send(new Uint8Array([1]), 10_000);
    await getWrappedTransport(exporter).send(new Uint8Array([2]), 500);

    expect(innerTransport.send).toHaveBeenNthCalledWith(1, expect.any(Uint8Array), 10_000);
    expect(innerTransport.send).toHaveBeenNthCalledWith(2, expect.any(Uint8Array), 500);
    controller.dispose();
  });

  test("skips backoff and delayed Retry-After retries during shutdown but preserves immediate Retry-After", async () => {
    vi.useFakeTimers();
    const controller = createOtlpShutdownController();
    const responses: MockExportResponse[] = [
      // Case 1: backoff-only 503 without Retry-After should not retry during shutdown.
      { status: "retryable" },
      // Case 2: 503 with delayed Retry-After (1000ms) should not retry during shutdown.
      { status: "retryable", retryInMillis: 1_000 },
      // Case 3: 503 with immediate Retry-After (0ms / -1ms from Retry-After: 0) should retry and succeed.
      { status: "retryable", retryInMillis: 0 },
      { status: "success" },
      { status: "retryable", retryInMillis: -1 },
      { status: "success" },
    ];
    const { innerTransport } = createInnerTransport(async () => responses.shift()!);
    const exporter = controller.attach(createMockExporter(innerTransport));

    controller.beginShutdown();
    await expect(getWrappedTransport(exporter).send(new Uint8Array([1]), 10_000)).resolves.toEqual({
      status: "retryable",
    });
    expect(innerTransport.send).toHaveBeenCalledTimes(1);

    await expect(getWrappedTransport(exporter).send(new Uint8Array([2]), 10_000)).resolves.toEqual({
      status: "retryable",
      retryInMillis: 1_000,
    });
    expect(innerTransport.send).toHaveBeenCalledTimes(2);

    const retryZero = getWrappedTransport(exporter).send(new Uint8Array([3]), 1_000);
    await vi.advanceTimersByTimeAsync(0);
    await expect(retryZero).resolves.toEqual({ status: "success" });
    expect(innerTransport.send).toHaveBeenCalledTimes(4);

    const retryNegative = getWrappedTransport(exporter).send(new Uint8Array([4]), 1_000);
    await vi.advanceTimersByTimeAsync(0);
    await expect(retryNegative).resolves.toEqual({ status: "success" });
    expect(innerTransport.send).toHaveBeenCalledTimes(6);
    controller.dispose();
  });

  test("ignores exporters without OTLP retrying transport internals", () => {
    const controller = createOtlpShutdownController();
    const mockExporter = {
      export: vi.fn(),
      forceFlush: vi.fn(),
      shutdown: vi.fn(),
    };
    expect(controller.attach(mockExporter)).toBe(mockExporter);
    controller.beginShutdown();
    controller.dispose();
  });
});
