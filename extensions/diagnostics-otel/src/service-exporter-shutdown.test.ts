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

  test("tears down a stalled in-flight transport at the shutdown deadline and rejects later sends", async () => {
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

    await vi.advanceTimersByTimeAsync(1_999);
    expect(destroyAgent).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(destroyAgent).toHaveBeenCalledTimes(1);
    await expect(inFlight).resolves.toMatchObject({ status: "retryable" });

    // Subsequent sends after deadline expiration must fail immediately without touching the socket.
    await expect(
      getWrappedTransport(exporter).send(new Uint8Array([2]), 10_000),
    ).resolves.toMatchObject({
      status: "failure",
      error: expect.objectContaining({ message: "Request timed out" }),
    });
    expect(innerTransport.send).toHaveBeenCalledTimes(1);
    controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("caps default shutdown timeouts at 2s while preserving explicit shorter timeouts", async () => {
    vi.useFakeTimers();
    const controller = createOtlpShutdownController();
    const { innerTransport } = createInnerTransport(async () => ({ status: "success" }));
    const exporter = controller.attach(createMockExporter(innerTransport));

    controller.beginShutdown();
    await getWrappedTransport(exporter).send(new Uint8Array([1]), 10_000);
    await getWrappedTransport(exporter).send(new Uint8Array([2]), 500);

    expect(innerTransport.send).toHaveBeenNthCalledWith(1, expect.any(Uint8Array), 2_000);
    expect(innerTransport.send).toHaveBeenNthCalledWith(2, expect.any(Uint8Array), 500);
    controller.dispose();
  });

  test("skips backoff retries during shutdown but preserves immediate Retry-After retries", async () => {
    vi.useFakeTimers();
    const controller = createOtlpShutdownController();
    const responses: MockExportResponse[] = [
      // Case 1: backoff-only 503 without Retry-After should not retry during shutdown.
      { status: "retryable" },
      // Case 2: 503 with immediate Retry-After (0ms) should retry and succeed.
      { status: "retryable", retryInMillis: 0 },
      { status: "success" },
    ];
    const { innerTransport } = createInnerTransport(async () => responses.shift()!);
    const exporter = controller.attach(createMockExporter(innerTransport));

    controller.beginShutdown();
    await expect(getWrappedTransport(exporter).send(new Uint8Array([1]), 10_000)).resolves.toEqual({
      status: "retryable",
    });
    expect(innerTransport.send).toHaveBeenCalledTimes(1);

    const retrySuccess = getWrappedTransport(exporter).send(new Uint8Array([2]), 1_000);
    await vi.advanceTimersByTimeAsync(0);
    await expect(retrySuccess).resolves.toEqual({ status: "success" });
    expect(innerTransport.send).toHaveBeenCalledTimes(3);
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
