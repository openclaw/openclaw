import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetchWithSsrFGuard: vi.fn() }));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: mocks.fetchWithSsrFGuard,
}));

import { downloadVerifiedFile, sha256File } from "./llama-server-install.js";

const tempRoots: string[] = [];
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const expectFile = async (file: string, contents: string | Buffer) =>
  expect(await fs.readFile(file)).toEqual(Buffer.from(contents));
const expectMissing = async (file: string) =>
  expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
const expectEntries = async (dir: string, entries: string[] = []) =>
  expect((await fs.readdir(dir)).toSorted()).toEqual(entries.toSorted());

async function createDestination() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "llama-server-watchdog-"));
  tempRoots.push(root);
  return { destination: path.join(root, "model.gguf"), root };
}

afterEach(async () => {
  vi.useRealTimers();
  mocks.fetchWithSsrFGuard.mockReset();
  await Promise.all(
    tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

function download(
  destination: string,
  payload: Buffer,
  options: Partial<Parameters<typeof downloadVerifiedFile>[0]> = {},
) {
  return downloadVerifiedFile({
    url: "https://downloads.example/model.gguf",
    destination,
    expectedSha256: digest(payload),
    ...options,
  });
}

async function mockStreamingDownload() {
  const { fetchWithSsrFGuard } = await vi.importActual<
    typeof import("openclaw/plugin-sdk/ssrf-runtime")
  >("openclaw/plugin-sdk/ssrf-runtime");
  const started = createDeferred<{
    body: ReadableStreamDefaultController<Uint8Array>;
    signal: AbortSignal;
  }>();
  // Keep the real guard's timer and caller-signal composition; fake only network I/O.
  mocks.fetchWithSsrFGuard.mockImplementation((params) =>
    fetchWithSsrFGuard({
      ...params,
      capture: false,
      pinDns: false,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async (_url, init) => {
        const signal = init?.signal;
        assert(signal);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(body) {
              signal.addEventListener("abort", () => body.error(signal.reason), { once: true });
              started.resolve({ body, signal });
            },
          }),
        );
      },
    }),
  );
  return started;
}

describe("downloadVerifiedFile watchdog", () => {
  it("verifies a progressing download that takes forty minutes", async () => {
    const { destination, root } = await createDestination();
    const started = await mockStreamingDownload();
    const chunks = Array.from({ length: 40 }, (_, index) => Buffer.from(`chunk ${index}\n`));
    const payload = Buffer.concat(chunks);
    let progress = createDeferred<void>();
    const onProgress = vi.fn(() => progress.resolve());
    vi.useFakeTimers();
    const pending = download(destination, payload, {
      expectedSize: payload.byteLength,
      onProgress,
    });
    // Observe rejection immediately, including the old total deadline during the loop.
    const result = pending.catch((error: unknown) => error);
    const { body, signal } = await started.promise;
    for (const chunk of chunks) {
      await vi.advanceTimersByTimeAsync(60_000);
      if (signal.aborted) {
        break;
      }
      progress = createDeferred<void>();
      body.enqueue(chunk);
      await Promise.race([progress.promise, pending]);
    }
    if (!signal.aborted) {
      body.close();
    }
    expect(await result).toBeUndefined();
    await expectFile(destination, payload);
    expect(await sha256File(destination)).toBe(digest(payload));
    expect(onProgress).toHaveBeenCalledTimes(40);
    expect(onProgress).toHaveBeenLastCalledWith(
      expect.objectContaining({
        downloadedSize: payload.byteLength,
        totalSize: payload.byteLength,
      }),
    );
    await expectEntries(root, ["model.gguf"]);
  });

  it("aborts after five idle minutes and removes the partial download", async () => {
    const { destination, root } = await createDestination();
    const started = await mockStreamingDownload();
    const payload = Buffer.from("complete model");
    const chunk = payload.subarray(0, 4);
    const progress = createDeferred<void>();
    const caller = new AbortController();
    vi.useFakeTimers();
    const pending = download(destination, payload, {
      expectedSize: payload.byteLength,
      signal: caller.signal,
      onProgress: () => progress.resolve(),
    });
    const result = pending.catch((error: unknown) => error);
    try {
      const { body, signal } = await started.promise;
      await vi.advanceTimersByTimeAsync(60_000);
      body.enqueue(chunk);
      await Promise.race([progress.promise, pending]);

      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(signal.aborted).toBe(false);
      const entries = await fs.readdir(root);
      expect(entries).toEqual([expect.stringMatching(/^model\.gguf\.partial-/u)]);
      await expectFile(path.join(root, entries[0]!), chunk);
      await expectMissing(destination);

      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      expect(await result).toMatchObject({ name: "TimeoutError" });
      expect(caller.signal.aborted).toBe(false);
      await expectEntries(root);
    } finally {
      caller.abort();
      await result;
    }
  });
});
