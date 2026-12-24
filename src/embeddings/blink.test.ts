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
import { emitSessionIdentityMutation } from "../sessions/session-lifecycle-events.js";
import * as blink from "./blink.js";
import { localEmbeddings } from "./local.js";

const fork = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  fork,
}));

test("concurrent loaders recover an interrupted download and only publish verified bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blink-"));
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
  const asset = () => blink.ensureAsset(dir, "model.safetensors", digest, 64);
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

test("reports model storage failures to both active and queued searches", async () => {
  setRuntimeConfigSnapshot({ agents: { defaults: { experimental: { localEmbeddings: true } } } });
  const prepare = vi
    .spyOn(blink, "prepareModel")
    .mockRejectedValue(Object.assign(new Error(), { code: "ENOSPC" }));
  const reasons: string[] = [];
  const search = () =>
    localEmbeddings.search({
      query: "taps",
      documents: [{ text: "faucet" }],
      limit: 1,
      onUnavailable: (reason) => reasons.push(reason),
    });
  try {
    await Promise.all([search(), search()]);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(reasons).toEqual(["storage", "storage"]);
  } finally {
    prepare.mockRestore();
    setRuntimeConfigSnapshot({});
    clearRuntimeConfigSnapshot();
  }
});

test("reuses vectors after idle exit and drops them on deletion and switch-off", async () => {
  const batches: string[][] = [];
  vi.useFakeTimers();
  vi.spyOn(blink, "prepareModel").mockResolvedValue("model");
  fork.mockImplementation(() => {
    const child = new EventEmitter();
    return Object.assign(child, {
      connected: true,
      kill: vi.fn(),
      send(texts: string[]) {
        batches.push(texts);
        return child.emit("message", { vectors: texts.map(() => Float32Array.of(1)) });
      },
    });
  });
  const enable = () =>
    setRuntimeConfigSnapshot({ agents: { defaults: { experimental: { localEmbeddings: true } } } });
  const search = () =>
    localEmbeddings.search({ query: "taps", documents: [{ text: "faucet" }], limit: 1 });
  try {
    enable();
    await search();
    await vi.advanceTimersByTimeAsync(2001);
    expect((await search())?.hits).toEqual([{ index: 0, score: 1 }]);
    expect(fork).toHaveBeenCalledTimes(2);
    let read: AbortSignal | undefined;
    const cancelled = await localEmbeddings.search({
      query: "taps",
      limit: 1,
      documents: async (signal) => {
        read = signal;
        emitSessionIdentityMutation({
          agentId: "main",
          databaseIdentity: "main",
          kind: "delete",
          previous: { sessionKeys: ["agent:main:tap"] },
        });
        return [{ text: "deleted" }];
      },
    });
    expect(read?.aborted).toBe(true);
    expect(cancelled).toBeNull();
    await search();
    setRuntimeConfigSnapshot({});
    enable();
    await search();
    const cold = ["taps", "faucet"];
    expect(batches).toEqual([cold, ["taps"], cold, cold]);
  } finally {
    setRuntimeConfigSnapshot({});
    clearRuntimeConfigSnapshot();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
