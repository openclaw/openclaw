import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type {
  MemoryEmbeddingProvider,
  MemoryEmbeddingProviderRuntime,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import {
  createMemorySearchDeadlineControl,
  type MemorySearchDeadlineControl,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryManagerEmbeddingOps } from "./manager-embedding-ops.js";

const memoryWarnings = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/memory-core-host-engine-foundation", async (original) => {
  const actual =
    await original<typeof import("openclaw/plugin-sdk/memory-core-host-engine-foundation")>();
  return {
    ...actual,
    createSubsystemLogger: (...args: Parameters<typeof actual.createSubsystemLogger>) => {
      const logger = actual.createSubsystemLogger(...args);
      return args[0] === "memory"
        ? { ...logger, warn: (...warnArgs: unknown[]) => void memoryWarnings(...warnArgs) }
        : logger;
    },
  };
});

type EmbeddingQueryRetryHarness = {
  provider: MemoryEmbeddingProvider;
  embedQueryWithRetry: (
    text: string,
    signal?: AbortSignal,
    provider?: MemoryEmbeddingProvider,
    providerRuntime?: MemoryEmbeddingProviderRuntime,
    deadlineControl?: MemorySearchDeadlineControl,
  ) => Promise<number[]>;
  markEmbeddingProviderFailure: (error: unknown) => void;
  resolveEmbeddingTimeout: () => number;
  waitForEmbeddingRetry: (delayMs: number, action: string, signal?: AbortSignal) => Promise<void>;
};

function createEmbeddingQueryRetryHarness(
  embedQuery: MemoryEmbeddingProvider["embed"],
  timeoutMs = 60_000,
): EmbeddingQueryRetryHarness {
  const provider: MemoryEmbeddingProvider = {
    id: "test-provider",
    model: "test-embedding-model",
    embed: embedQuery,
    embedBatch: async () => [],
  };

  return Object.assign(Object.create(MemoryManagerEmbeddingOps.prototype), {
    provider,
    settings: {},
    resolveEmbeddingTimeout: () => timeoutMs,
    markEmbeddingProviderFailure: vi.fn(),
  }) as EmbeddingQueryRetryHarness;
}

function createEmbeddingBatchRetryHarness(
  embedBatch: MemoryEmbeddingProvider["embedBatch"],
  timeoutMs?: number,
) {
  const manager = Object.assign(
    createEmbeddingQueryRetryHarness(async () => [], timeoutMs),
    {
      waitForEmbeddingRetry: vi.fn(async () => {}),
    },
  ) as EmbeddingQueryRetryHarness & {
    embedBatchWithRetry: (
      inputs: Parameters<MemoryEmbeddingProvider["embedBatch"]>[0],
    ) => Promise<number[][]>;
    waitForEmbeddingRetry: ReturnType<typeof vi.fn>;
  };
  manager.provider.embedBatch = embedBatch;
  return manager;
}

const rateLimitError = () =>
  Object.assign(new Error("gemini embeddings failed (429)"), { status: 429, retryAfterMs: 60_000 });

const documentInput = () => ({
  text: "first second",
  parts: [
    { type: "text" as const, text: "first" },
    { type: "text" as const, text: " second" },
  ],
});

describe("memory model input formatting", () => {
  it.each<[string, string, boolean, string?, { query: string; document: string }?]>([
    [
      "local",
      "hf:ggml-org/embeddinggemma-300m-qat-q8_0-GGUF/embeddinggemma-300m-qat-Q8_0.gguf",
      true,
    ],
    ["ollama", "embeddinggemma:latest", true],
    ["ollama", "embeddinggemma-2:270m", true],
    ["lmstudio", "text-embedding-embeddinggemma-300m", true],
    ["openai-compatible", "google/embeddinggemma-300m", true],
    ["local", "/models/EmbeddingGemma-300m.Q8_0.gguf", true],
    ["openai-compatible", "nomic-embed-text", false],
    ["openai-compatible", "other/embeddinggemmax", false],
    ["gemini", "gemini-embedding-2", false],
    ["local", "embeddinggemma", true, "custom: "],
    ["ollama", "embeddinggemma", false, undefined, { query: "", document: "" }],
  ])(
    "formats query and document inputs for %s/%s",
    async (id, model, prefixed, queryInstruction, inputFormat) => {
      const embed = vi.fn<MemoryEmbeddingProvider["embed"]>(async () => [1, 0]);
      const embedBatch = vi.fn<MemoryEmbeddingProvider["embedBatch"]>(async (inputs) =>
        inputs.map(() => [0, 1]),
      );
      const manager = createEmbeddingBatchRetryHarness(embedBatch);
      Object.assign(manager.provider, { id, model, embed });
      Object.assign(manager, { settings: { queryInstruction, inputFormat } });
      const document = documentInput();

      await expect(manager.embedQueryWithRetry("find this")).resolves.toEqual([1, 0]);
      await expect(manager.embedBatchWithRetry(["remember this", document])).resolves.toEqual([
        [0, 1],
        [0, 1],
      ]);

      expect(embed.mock.calls[0]?.[0]).toBe(
        queryInstruction
          ? `${queryInstruction}find this`
          : prefixed
            ? "task: search result | query: find this"
            : "find this",
      );
      expect(embed.mock.calls[0]?.[1]?.queryInstructionApplied).toBe(
        queryInstruction || inputFormat ? true : undefined,
      );
      expect(embedBatch.mock.calls[0]?.[1]?.documentFormatApplied).toBe(
        inputFormat ? true : undefined,
      );
      expect(embedBatch.mock.calls[0]?.[0]).toEqual(
        prefixed
          ? [
              "title: none | text: remember this",
              {
                text: "title: none | text: first second",
                parts: [
                  { type: "text", text: "title: none | text: first" },
                  { type: "text", text: " second" },
                ],
              },
            ]
          : ["remember this", document],
      );
      expect(document).toEqual(documentInput());
    },
  );
});

describe("memory embedding query retry cancellation", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("waits for an already-active readiness phase before arming its query deadline", async () => {
    vi.useFakeTimers();
    const control = createMemorySearchDeadlineControl();
    control.report("pause");
    const ready = createDeferred<void>();
    const embedQuery = vi.fn<MemoryEmbeddingProvider["embed"]>(async () => {
      await ready.promise;
      return [1, 0, 0, 0];
    });
    const manager = createEmbeddingQueryRetryHarness(embedQuery);
    const pending = manager.embedQueryWithRetry(
      "search terms",
      undefined,
      undefined,
      undefined,
      control,
    );
    void pending.catch(() => {});
    try {
      await vi.advanceTimersByTimeAsync(70_000);
      expect(embedQuery).toHaveBeenCalledOnce();
      expect(embedQuery.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
      control.report("resume");
      ready.resolve();
      await expect(pending).resolves.toEqual([1, 0, 0, 0]);
    } finally {
      ready.resolve();
      await vi.runAllTimersAsync();
      await pending.catch(() => {});
    }
  });

  it("cancels provider backoff immediately without sending a second request", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const abortReason = new Error("memory search was cancelled");
    const embedQuery = vi
      .fn<MemoryEmbeddingProvider["embed"]>()
      .mockRejectedValue(rateLimitError());
    const manager = createEmbeddingQueryRetryHarness(embedQuery, 10_000);
    const waitForRetrySpy = vi.spyOn(manager, "waitForEmbeddingRetry");

    const pending = manager.embedQueryWithRetry("search terms", controller.signal);
    await vi.advanceTimersByTimeAsync(0);

    expect(embedQuery).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    const firstDelayMs = waitForRetrySpy.mock.calls[0]?.[0];
    expect(firstDelayMs).toBeGreaterThanOrEqual(6400);
    expect(firstDelayMs).toBeLessThanOrEqual(8000);

    controller.abort(abortReason);

    await expect(pending).rejects.toMatchObject({
      code: "MEMORY_EMBEDDING_OPERATION_FAILED",
      operation: "query",
      cause: { message: "aborted", cause: abortReason },
    });
    expect(embedQuery).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never starts a provider request for an already-cancelled search", async () => {
    const abortReason = new Error("memory search was cancelled");
    const embedQuery = vi.fn<MemoryEmbeddingProvider["embed"]>();
    const manager = createEmbeddingQueryRetryHarness(embedQuery);

    await expect(
      manager.embedQueryWithRetry("search terms", AbortSignal.abort(abortReason)),
    ).rejects.toMatchObject({
      code: "MEMORY_EMBEDDING_OPERATION_FAILED",
      operation: "query",
      cause: abortReason,
    });
    expect(embedQuery).not.toHaveBeenCalled();
  });

  it("reaches caller fallback within the memory_search deadline after a hinted 429", async () => {
    vi.useFakeTimers();
    const waits: number[] = [];
    const embedQuery = vi
      .fn<MemoryEmbeddingProvider["embed"]>()
      .mockRejectedValue(rateLimitError());
    const manager = Object.assign(createEmbeddingQueryRetryHarness(embedQuery), {
      waitForEmbeddingRetry: async (delayMs: number, _action: string, signal?: AbortSignal) => {
        waits.push(delayMs);
        await sleepWithAbort(delayMs, signal);
      },
    }) as EmbeddingQueryRetryHarness;
    const fallback = vi.fn(async () => [0, 1, 0, 0]);

    const pending = manager.embedQueryWithRetry("search terms").catch(fallback);
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toEqual([0, 1, 0, 0]);
    expect(embedQuery).toHaveBeenCalledTimes(3);
    expect(fallback).toHaveBeenCalledOnce();
    expect(waits.every((delayMs) => delayMs <= 8_000)).toBe(true);
    expect(waits.reduce((total, delayMs) => total + delayMs, 0)).toBeLessThan(15_000);
  });

  it("retries provider success that arrives after each embedding deadline", async () => {
    vi.useFakeTimers();
    let elapsedMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsedMs);
    const operationSignals: AbortSignal[] = [];
    const embedQuery = vi.fn<MemoryEmbeddingProvider["embed"]>(async (_input, options) => {
      if (options?.signal) {
        operationSignals.push(options.signal);
      }
      elapsedMs += 11;
      return [1, 0, 0, 0];
    });
    const manager = createEmbeddingQueryRetryHarness(embedQuery, 10);
    const pending = manager.embedQueryWithRetry("search terms");
    void pending.catch(() => {});

    await vi.runAllTimersAsync();

    const timeoutMessage = "memory embeddings query timed out after 0s";
    await expect(pending).rejects.toMatchObject({
      code: "MEMORY_EMBEDDING_OPERATION_FAILED",
      operation: "query",
      cause: { message: timeoutMessage },
    });
    expect(embedQuery).toHaveBeenCalledTimes(3);
    expect(operationSignals).toHaveLength(3);
    expect(operationSignals.every((signal) => signal.aborted)).toBe(true);
    expect(operationSignals.every((signal) => signal.reason?.message === timeoutMessage)).toBe(
      true,
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe.each(["text", "structured"])("memory embedding batch retry boundary (%s)", (kind) => {
  const batchInputs = (texts: string[]) =>
    kind === "text" ? texts : texts.map((text) => ({ text }));
  it("recovers a watchdog timeout through smaller requests in input order", async () => {
    vi.useFakeTimers();
    const aborted: number[] = [];
    const embedBatch = vi.fn<MemoryEmbeddingProvider["embedBatch"]>(async (inputs, options) => {
      if (inputs.length > 1) {
        return await new Promise<number[][]>((_, reject) => {
          options?.signal?.addEventListener("abort", () => {
            aborted.push(inputs.length);
            reject(new Error("embedding request aborted"));
          });
        });
      }
      return inputs.map((input) => [Number(typeof input === "string" ? input : input.text)]);
    });
    const manager = createEmbeddingBatchRetryHarness(embedBatch);
    const pending = manager.embedBatchWithRetry(batchInputs(["0", "1", "2"]));
    const result = expect(pending).resolves.toEqual([[0], [1], [2]]);
    void result.catch(() => {});
    try {
      await vi.runAllTimersAsync();
      await result;
      expect(aborted).toEqual([3, 2]);
      expect(embedBatch.mock.calls.map(([inputs]) => inputs.length)).toEqual([3, 2, 1, 1, 1]);
      expect(manager.waitForEmbeddingRetry).not.toHaveBeenCalled();
      expect(manager.markEmbeddingProviderFailure).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("splits a provider row-cap error without retrying oversized requests", async () => {
    const items = Array.from({ length: 33 }, (_, index) => `item-${index}`);
    const embedBatch = vi.fn<MemoryEmbeddingProvider["embedBatch"]>(async (inputs) => {
      const texts = inputs.map((input) => (typeof input === "string" ? input : input.text));
      if (texts.length > 10) {
        throw new Error(
          'openai-compatible embeddings failed: HTTP 400: {"error":{"message":"<400> InternalError.Algo.InvalidParameter: Value error, batch size is invalid, it should not be larger than 10.: input.contents","type":"InvalidParameter","code":"InvalidParameter"}}',
        );
      }
      return texts.map((text) => [Number.parseInt(text.slice(5), 10)]);
    });
    const manager = createEmbeddingBatchRetryHarness(embedBatch);

    await expect(manager.embedBatchWithRetry(batchInputs(items))).resolves.toEqual(
      items.map((_, index) => [index]),
    );
    expect(embedBatch.mock.calls.map(([texts]) => texts.length)).toEqual([33, 10, 10, 10, 3]);
    expect(manager.waitForEmbeddingRetry).not.toHaveBeenCalled();
    expect(manager.markEmbeddingProviderFailure).not.toHaveBeenCalled();
  });

  // #183556: Mistral rejects the whole batch by aggregate tokens, not by item count.
  it("splits an aggregate-token rejection recursively until every batch fits", async () => {
    const items = Array.from({ length: 33 }, (_, index) => `item-${index}`);
    const embedBatch = vi.fn<MemoryEmbeddingProvider["embedBatch"]>(async (inputs) => {
      const texts = inputs.map((input) => (typeof input === "string" ? input : input.text));
      if (texts.join("").length > 60) {
        throw new Error(
          'openai-compatible embeddings failed: HTTP 400: {"object":"error","message":"Too many tokens overall, split into more batches.","type":"invalid_request_prompt","code":"3210"}',
        );
      }
      return texts.map((text) => [Number.parseInt(text.slice(5), 10)]);
    });
    const manager = createEmbeddingBatchRetryHarness(embedBatch);

    await expect(manager.embedBatchWithRetry(batchInputs(items))).resolves.toEqual(
      items.map((_, index) => [index]),
    );
    const sizes = embedBatch.mock.calls.map(([texts]) => texts.length);
    expect(sizes[0]).toBe(33);
    expect(sizes.slice(1).every((size) => size < 33)).toBe(true);
    expect(manager.waitForEmbeddingRetry).not.toHaveBeenCalled();
    expect(manager.markEmbeddingProviderFailure).not.toHaveBeenCalled();
  });

  it.each([
    [
      '{"error":{"code":"InvalidParameter","message":"The parameter input specified in the request is not valid. Request id: fixture-000597000","param":"input"}}',
      ["one", "two"],
    ],
    ["batch size is invalid, it should not be larger than 10", ["one"]],
  ] satisfies [string, string[]][])("does not retry or split %s", async (message, items) => {
    const embedBatch = vi.fn<MemoryEmbeddingProvider["embedBatch"]>(async () => {
      throw new Error(`openai-compatible embeddings failed: HTTP 400: ${message}`);
    });
    const manager = createEmbeddingBatchRetryHarness(embedBatch);

    await expect(manager.embedBatchWithRetry(batchInputs(items))).rejects.toMatchObject({
      code: "MEMORY_EMBEDDING_OPERATION_FAILED",
      operation: kind === "text" ? "batch" : "structured-batch",
    });
    expect(embedBatch).toHaveBeenCalledOnce();
    expect(embedBatch.mock.calls[0]?.[0]).toEqual(batchInputs(items));
    expect(manager.waitForEmbeddingRetry).not.toHaveBeenCalled();
    expect(manager.markEmbeddingProviderFailure).toHaveBeenCalledOnce();
  });
});

describe("memory embedding batch slow warning", () => {
  it("warns once while a batch with a longer provider budget is still running", async () => {
    vi.useFakeTimers();
    memoryWarnings.mockClear();
    try {
      const embedBatch = vi.fn<MemoryEmbeddingProvider["embedBatch"]>(async (inputs) => {
        await sleepWithAbort(150_000);
        return inputs.map(() => [1]);
      });
      const manager = createEmbeddingBatchRetryHarness(embedBatch, 600_000);
      const pending = manager.embedBatchWithRetry(["note"]);

      await vi.advanceTimersByTimeAsync(119_000);
      expect(memoryWarnings).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(31_000);

      await expect(pending).resolves.toEqual([[1]]);
      expect(memoryWarnings.mock.calls).toEqual([
        [
          "memory embeddings: test-provider batch (1 input) still running after 120s; memory indexing waits until it finishes or times out after 600s. Check that test-provider is responding.",
        ],
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
