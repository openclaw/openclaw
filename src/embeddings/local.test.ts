import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import * as hs from "./hs.js";
import { localEmbeddings } from "./local.js";

const fork = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  fork,
}));

test("concurrent loaders recover an interrupted download and only publish verified bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hs-"));
  const data = "verified weights";
  const digest = createHash("sha256").update(data).digest("hex");
  const download = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("connection reset"));
          },
        }),
      ),
    )
    .mockImplementation(async () => new Response(data));
  vi.stubGlobal("fetch", download);
  const asset = () => hs.ensureAsset(dir, "model.safetensors", digest, 64);
  try {
    await writeFile(join(dir, "model.safetensors.part"), "abandoned");
    const [a, b] = await Promise.all([asset(), asset()]);
    expect(await readFile(a, "utf8")).toBe(data);
    expect(b).toBe(a);
    expect(download).toHaveBeenCalledTimes(2);
    await writeFile(a, "corrupt");
    download.mockImplementation(async () => new Response("wrong weights"));
    await expect(asset()).rejects.toThrow("digest");
    expect(await readdir(dir)).toEqual(["model.safetensors"]);
    expect(await readFile(a, "utf8")).toBe("corrupt");
  } finally {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(["storage", "platform"])(
  "reports %s failures to active and queued searches",
  async (reason) => {
    setRuntimeConfigSnapshot({ agents: { defaults: { experimental: { localEmbeddings: true } } } });
    const prepare = vi.spyOn(hs, "prepareModel");
    if (reason === "platform") {
      prepare.mockResolvedValue(null);
    } else {
      prepare.mockRejectedValue(Object.assign(new Error(), { code: "ENOSPC" }));
    }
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
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(reasons).toEqual([reason, reason]);
    } finally {
      prepare.mockRestore();
      setRuntimeConfigSnapshot({});
      clearRuntimeConfigSnapshot();
    }
  },
);

test("shares hs across callers, reuses plugin vectors after idle exit and clears them on switch-off", async () => {
  const batches: string[][] = [];
  const controller = new AbortController();
  vi.useFakeTimers();
  vi.spyOn(hs, "prepareModel").mockResolvedValue("model");
  fork.mockImplementation(() => {
    const child = new EventEmitter();
    return Object.assign(child, {
      connected: true,
      kill: vi.fn(),
      send(texts: string[]) {
        batches.push(texts);
        if (texts.includes("cancel")) {
          controller.abort();
        }
        return child.emit("message", {
          model: "hs",
          vectors: texts.map((text) => Float32Array.of(text === "garden" ? 0.5 : 1)),
        });
      },
    });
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
    expect(fork).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2001);
    await search();
    expect(fork).toHaveBeenCalledTimes(2);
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
  } finally {
    setRuntimeConfigSnapshot({});
    clearRuntimeConfigSnapshot();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
