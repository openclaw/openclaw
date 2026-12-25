import { expect, test, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { localEmbeddings } from "./local.js";

const { create, lookup } = vi.hoisted(() => ({ create: vi.fn(), lookup: vi.fn() }));
vi.mock(import("../plugins/embedding-providers.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  getRegisteredEmbeddingProvider: lookup,
}));
const entry = {
  ownerPluginId: "onnx",
  adapter: { create, transport: "local", defaultModel: "hs-embed-1" },
};

test.each(["storage", "platform", "plugin"])(
  "reports %s failures to active and queued searches",
  async (reason) => {
    setRuntimeConfigSnapshot({ agents: { defaults: { experimental: { localEmbeddings: true } } } });
    lookup.mockReturnValue(reason === "plugin" ? undefined : entry);
    create.mockResolvedValue({
      provider:
        reason === "platform"
          ? null
          : {
              embedBatch: vi.fn().mockRejectedValue(Object.assign(new Error(), { code: "ENOSPC" })),
            },
    });
    const reasons: string[] = [];
    const search = () =>
      localEmbeddings.search({
        query: "taps",
        documents: [{ text: "faucet" }],
        limit: 1,
        onUnavailable: (failure) => reasons.push(failure),
      });
    try {
      await Promise.all([search(), search()]);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(reasons).toEqual([reason, reason]);
    } finally {
      lookup.mockClear();
      create.mockReset();
      setRuntimeConfigSnapshot({});
      clearRuntimeConfigSnapshot();
    }
  },
);

test("shares hs across callers, reuses plugin vectors after idle exit and clears them on switch-off", async () => {
  const batches: string[][] = [];
  const controller = new AbortController();
  vi.useFakeTimers();
  const close = vi.fn();
  lookup.mockReturnValue(entry);
  create.mockResolvedValue({
    provider: {
      model: "hs",
      close,
      async embedBatch(texts: string[]) {
        batches.push(texts);
        if (texts.includes("cancel")) {
          controller.abort();
        }
        return texts.map((text) => [text === "garden" ? 0.5 : 1]);
      },
    },
  });
  const enable = () =>
    setRuntimeConfigSnapshot({ agents: { defaults: { experimental: { localEmbeddings: true } } } });
  const search = () =>
    localEmbeddings.search({
      query: "taps",
      documents: [{ text: "garden" }, { text: "faucet" }],
      limit: 1,
    });
  try {
    enable();
    const [vector, hits] = await Promise.all([localEmbeddings.embed("garden"), search()]);
    expect(vector).toEqual({ model: "hs", vector: [0.5] });
    expect(hits?.hits).toEqual([{ index: 1, score: 1 }]);
    expect(create).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2001);
    expect(close).toHaveBeenCalledOnce();
    await search();
    expect(create).toHaveBeenCalledTimes(2);
    setRuntimeConfigSnapshot({});
    expect(await search()).toBeNull();
    enable();
    await search();
    const cold = ["taps", "garden", "faucet"];
    expect(batches).toEqual([["garden"], cold, ["taps"], cold]);
    const cancelled = await localEmbeddings.search({
      query: "cancel",
      documents: Array.from({ length: 20 }, (_, i) => ({ text: "page " + i })),
      limit: 1,
      signal: controller.signal,
    });
    expect(cancelled).toBeNull();
    expect(batches.flat()).not.toContain("page 19");
    lookup.mockReturnValue({ ...entry, adapter: { ...entry.adapter } });
    create.mockResolvedValue({ provider: { model: "reloaded", embedBatch: async () => [[1]] } });
    expect((await localEmbeddings.embed("garden"))?.model).toBe("reloaded");
  } finally {
    setRuntimeConfigSnapshot({});
    clearRuntimeConfigSnapshot();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
