import { createRetryRunner } from "@openclaw/retry";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { postJsonWithRetry } from "./batch-http.js";
import { withRemoteHttpResponse } from "./remote-http.js";

vi.mock("./remote-http.js", () => ({
  withRemoteHttpResponse: vi.fn(),
}));

const remoteHttpMock = vi.mocked(withRemoteHttpResponse);

function createBatchRetry(
  sleep: (ms: number) => Promise<void>,
  draw = 0.5,
): ReturnType<typeof createRetryRunner> {
  const run = createRetryRunner({ random: () => draw });
  return (fn, options, initialDelayMs) =>
    run(fn, typeof options === "object" ? { sleep, ...options } : options, initialDelayMs);
}

describe("postJsonWithRetry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { draw: 0.25, firstWaitMs: 315 },
    { draw: 0.5, firstWaitMs: 330 },
  ])(
    "recovers the batch payload after a $firstWaitMs ms wait at draw $draw",
    async ({ draw, firstWaitMs }) => {
      remoteHttpMock
        .mockImplementationOnce(async (params) =>
          params.onResponse(new Response("busy", { status: 503 })),
        )
        .mockImplementationOnce(async (params) =>
          params.onResponse(Response.json({ ok: true, ids: [1, 2] })),
        );
      const waits: number[] = [];

      await expect(
        postJsonWithRetry({
          url: "https://memory.example/v1/batch",
          headers: {},
          body: { chunks: ["a", "b"] },
          errorPrefix: "memory batch failed",
          retryImpl: createBatchRetry(async (delayMs) => void waits.push(delayMs), draw),
        }),
      ).resolves.toEqual({ ok: true, ids: [1, 2] });

      expect(remoteHttpMock).toHaveBeenCalledTimes(2);
      expect(waits).toEqual([firstWaitMs]);
    },
  );

  it.each([429, 503])("keeps HTTP %s on the existing short batch retry budget", async (status) => {
    remoteHttpMock.mockImplementation(async (params) =>
      params.onResponse(new Response("retry later", { status, headers: { "Retry-After": "60" } })),
    );
    const waits: number[] = [];

    await expect(
      postJsonWithRetry({
        url: "https://memory.example/v1/batch",
        headers: {},
        body: { chunks: ["a"] },
        errorPrefix: "memory batch failed",
        retryImpl: createBatchRetry(async (delayMs) => void waits.push(delayMs)),
      }),
    ).rejects.toMatchObject({ status, retryAfterMs: 60_000 });

    expect(remoteHttpMock).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([330, 600]);
  });

  it("does not retry rejected batch input", async () => {
    remoteHttpMock.mockImplementationOnce(async (params) =>
      params.onResponse(new Response("invalid input", { status: 400 })),
    );
    const sleep = vi.fn(async () => {});

    await expect(
      postJsonWithRetry({
        url: "https://memory.example/v1/batch",
        headers: {},
        body: { chunks: [] },
        errorPrefix: "memory batch failed",
        retryImpl: createBatchRetry(sleep),
      }),
    ).rejects.toMatchObject({ status: 400, message: "memory batch failed (400): invalid input" });

    expect(remoteHttpMock).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });
});
