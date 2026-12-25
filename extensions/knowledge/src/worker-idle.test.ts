import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { getResourceProfile } from "openclaw/plugin-sdk/resource-profile";
import { expect, it, vi } from "vitest";
import { ATTACHMENT_CHUNK_BYTES } from "./attachment-contract.js";
import { attachWorkspaceFile } from "./attachment-file.js";
import { RegistryClient } from "./registry-client.js";
import { StoreRuntime } from "./store-runtime.js";
import { parsePolicy } from "./stores-config.js";
import { Stores } from "./stores.js";
import {
  afterTest,
  apiFor,
  createVault,
  hostApi,
  plainAccess,
  toolContext,
  useTestTempDirs,
} from "./test-support.js";

vi.mock("openclaw/plugin-sdk/resource-profile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/resource-profile")>()),
  getResourceProfile: vi.fn(() => "standard"),
}));

const dirs = useTestTempDirs();
const workerOf = (client: object) => Reflect.get(client, "worker") as Worker | undefined;
function idleClock() {
  vi.mocked(getResourceProfile).mockReturnValue("lean");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  afterTest(() => {
    vi.useRealTimers();
    vi.mocked(getResourceProfile).mockReturnValue("standard");
  });
}

it("unwatched storage keeps a queued multi-RPC upload and its verified catalog across idle periods", async () => {
  const base = dirs.make("knowledge-idle-upload-"),
    { config, root } = await createVault(base),
    runtime = new StoreRuntime(config),
    access = plainAccess(),
    context = toolContext(hostApi(base).api),
    entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  context.tool.workspaceDir = base;
  idleClock();
  afterTest(() => release.resolve());
  afterTest(() => runtime.retire());
  const bytes = Buffer.alloc(ATTACHMENT_CHUNK_BYTES + 1, 65),
    input = {
      requestId: randomUUID(),
      expectedVaultId: config.vaultId,
      filePath: "source.txt",
      filename: "source.txt",
      attribution: "Synthetic idle lifecycle fixture",
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  await writeFile(path.join(base, input.filePath), bytes);
  let paused = false;
  const upload = () =>
    runtime.enqueue(access.assertCurrent, () =>
      attachWorkspaceFile(input, context, access.assertCurrent, async (chunk) => {
        const result = await runtime.client.call("attach", access, chunk);
        if (!paused) {
          paused = true;
          entered.resolve();
          await release.promise;
        }
        return result;
      }),
    );
  const uploading = upload();
  await entered.promise;
  const worker = workerOf(runtime.client)!;
  const following = vi.fn();
  const queued = runtime.enqueue(access.assertCurrent, async () => {
    following();
    return runtime.client.call("catalog", access);
  });
  await vi.advanceTimersByTimeAsync(60_001);
  expect(workerOf(runtime.client), "RPC silence is not lane settlement").toBe(worker);
  expect(worker.threadId).toBeGreaterThan(0);
  expect(following).not.toHaveBeenCalled();
  release.resolve();
  const receipt = await uploading;
  const catalog = await queued;
  expect(receipt.state).toBe("complete");
  expect(receipt.evidence?.sha256).toBe(input.sha256);
  expect(await readFile(path.join(root, "private", receipt.evidence!.path))).toEqual(bytes);
  expect(following).toHaveBeenCalledOnce();

  await vi.advanceTimersByTimeAsync(120_000);
  const afterIdle = await runtime.enqueue(access.assertCurrent, () =>
    runtime.client.call("catalog", access),
  );
  expect(afterIdle.checkedAt).toBe(catalog.checkedAt);
  expect(await upload()).toEqual(receipt);
  expect(workerOf(runtime.client)).toBe(worker);
});

it("cancels an abandoned project scan and rechecks edits for subsequent recalls", async () => {
  const base = dirs.make("knowledge-recall-expiry-");
  const { config, root } = await createVault(base, {
    writesEnabled: false,
  });
  const api = apiFor(base, config, { policy: { operatorRead: false } });
  const stores = new Stores(api, parsePolicy(api.pluginConfig), () => {});
  afterTest(() => stores.stop());
  const opened = await stores.open(() => plainAccess(), { provision: false });
  if (opened.kind !== "ready") {
    throw new Error(opened.message);
  }
  const { runtime, access: current } = opened;
  const catalog = () =>
    runtime.enqueue(current.assertCurrent, () => runtime.client.call("catalog", current));
  const initial = await catalog();
  const file = path.join(root, "private", "release.md");
  const raw = `---\n${JSON.stringify({
    format: "knowledge-record-v1",
    id: "synthetic_release",
    title: "Release procedure",
    kind: "page",
    type: "note",
    revision: 1,
    scope: { visibility: "private" },
    lifecycle: "active",
    recorded_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    recall: {
      summary: "Use the documented release procedure.",
      projects: ["github.com/synthetic/release"],
      approved_by: "owner-private",
      approved_at: "2026-01-01T00:00:00Z",
    },
  })}\n---\n\n# Release procedure\n`;
  await writeFile(file, raw);
  let active = true;
  const expired = {
    ...current,
    assertCurrent() {
      if (!active) {
        throw new Error("caller expired");
      }
      current.assertCurrent();
    },
  };
  const worker = workerOf(runtime.client)!;
  const post = worker.postMessage.bind(worker);
  const admission = vi.spyOn(worker, "postMessage");
  const expireAfterDispatch = () => {
    active = true;
    admission.mockImplementationOnce((...args) => {
      post(...args);
      active = false;
    });
  };
  afterTest(() => admission.mockRestore());
  const request = { kind: "project" as const, limit: 48 };
  const recall = (access = current) =>
    stores.recallRead(runtime.vaultId, "memoryCandidates", access, request);
  expireAfterDispatch();
  await expect(recall(expired)).rejects.toThrow("caller expired");
  const settledAt = new Date().toISOString();
  await delay(5);
  const observed = await catalog();
  expect(observed.checkedAt > initial.checkedAt).toBe(true);
  expect(observed.checkedAt > settledAt).toBe(true);
  admission.mockClear();
  const results = await Promise.all([recall(), recall()]);
  expect(admission).toHaveBeenCalledOnce();
  expect(results.map((result) => result.records.map((record) => record.id))).toEqual([
    ["synthetic_release"],
    ["synthetic_release"],
  ]);
  admission.mockClear();
  const workerCheck = new Promise<void>((resolve) => {
    worker.once("message", () => resolve());
  });
  const verifying = recall();
  await workerCheck;
  await writeFile(path.join(root, "private", "duplicate.md"), raw);
  expect((await recall()).records).toEqual([]);
  await verifying;
  expect(admission).toHaveBeenCalledTimes(2);

  await writeFile(path.join(root, "vault.json"), "{}");
  await expect(recall()).rejects.toThrow("Knowledge store identity or storage is unavailable");
  expireAfterDispatch();
  await expect(recall(expired)).rejects.toThrow("caller expired");
});

it("removes cancelled queued work and serves interactive work before background reads", async () => {
  const base = dirs.make("knowledge-lane-"),
    { config } = await createVault(base),
    runtime = new StoreRuntime(config),
    entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  afterTest(() => release.resolve());
  afterTest(() => runtime.retire());
  const access = plainAccess();
  const controller = new AbortController();
  const first = runtime.enqueue(access.assertCurrent, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const background = runtime.enqueue(access.assertCurrent, async () => "background", {
    background: true,
  });
  const cancelledWork = vi.fn(async () => "cancelled");
  const cancelled = runtime.enqueue(access.assertCurrent, cancelledWork, {
    signal: controller.signal,
  });
  const completed: string[] = [];
  const interactive = runtime.enqueue(access.assertCurrent, async () => "interactive");
  void background.then((result) => completed.push(result));
  void interactive.then((result) => completed.push(result));
  controller.abort(new Error("request finished"));
  await expect(cancelled).rejects.toThrow("request finished");
  expect(completed).toEqual([]);
  release.resolve();
  await Promise.all([first, background, interactive]);
  expect(completed).toEqual(["interactive", "background"]);
  expect(cancelledWork).not.toHaveBeenCalled();
});

it("keeps a dispatched standing index read available to current callers after timeout", async () => {
  const base = dirs.make("knowledge-index-expiry-");
  const { config, root } = await createVault(base, { writesEnabled: false });
  const api = apiFor(base, config, { policy: { operatorRead: false } });
  const stores = new Stores(api, parsePolicy(api.pluginConfig), () => {});
  afterTest(() => stores.stop());
  const opened = await stores.open(() => plainAccess(), { provision: false });
  if (opened.kind !== "ready") {
    throw new Error(opened.message);
  }
  const { runtime, access } = opened;
  await runtime.enqueue(access.assertCurrent, () => runtime.client.call("catalog", access));
  await writeFile(
    path.join(root, "private", "index.md"),
    `---\n${JSON.stringify({
      format: "knowledge-record-v1",
      id: "synthetic_index",
      title: "Synthetic index entry",
      kind: "page",
      type: "note",
      revision: 1,
      scope: { visibility: "private" },
      lifecycle: "active",
      recorded_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    })}\n---\n\nSynthetic body.\n`,
  );

  const worker = workerOf(runtime.client)!;
  const sent = vi.spyOn(worker, "postMessage");
  afterTest(() => sent.mockRestore());
  const budget = new AbortController();
  const read = (caller = access) =>
    stores.recallRead(runtime.vaultId, "memoryIndex", caller, {
      asOf: Date.parse("2026-01-02T00:00:00Z"),
    });
  worker.once("message", () => budget.abort(new Error("prompt budget expired")));
  await expect(read({ ...access, signal: budget.signal })).rejects.toThrow("prompt budget expired");

  let revoked = false;
  const denied = read({
    ...access,
    assertCurrent() {
      access.assertCurrent();
      if (revoked) {
        throw new Error("access revoked");
      }
    },
  });
  const current = read();
  revoked = true;
  await expect(denied).rejects.toThrow("access revoked");
  await expect(current).resolves.toEqual({
    text: expect.stringContaining("Synthetic index entry"),
    ids: ["synthetic_index"],
  });
  expect(sent).toHaveBeenCalledOnce();
});

it("preserves the published result for an identical read queued after a write", async () => {
  const { config } = await createVault(dirs.make("knowledge-lane-publication-"));
  const runtime = new StoreRuntime(config);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  afterTest(() => release.resolve());
  afterTest(() => runtime.retire());
  const { assertCurrent } = plainAccess();
  let value = "original";
  const read = () =>
    runtime.read(
      "private:memoryIndex",
      assertCurrent,
      async () => {
        const snapshot = value;
        entered.resolve();
        await release.promise;
        return snapshot;
      },
      { finishInFlight: true },
    );
  const before = read();
  await entered.promise;
  const write = runtime.enqueue(assertCurrent, async () => {
    value = "published";
  });
  const after = read();
  release.resolve();
  await expect(Promise.all([before, write, after])).resolves.toEqual([
    "original",
    undefined,
    "published",
  ]);
});

it("registry retirement preserves facts, excludes pending RPCs and joins exit before demand restart", async () => {
  const base = dirs.make("knowledge-idle-registry-"),
    registry = new RegistryClient(() => base),
    exited = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  idleClock();
  afterTest(() => release.resolve());
  afterTest(() => registry.dispose());
  const snapshot = await registry.load(),
    worker = workerOf(registry)!;
  await vi.advanceTimersByTimeAsync(59_999);
  expect(workerOf(registry)).toBe(worker);
  const pending = registry.call("maintenance", { nextRunAt: 123 });
  vi.advanceTimersByTime(60_001);
  expect(workerOf(registry)).toBe(worker);
  await pending;
  const terminate = worker.terminate.bind(worker);
  const closing = vi.spyOn(worker, "terminate").mockImplementation(async () => {
    const code = await terminate();
    exited.resolve();
    await release.promise;
    return code;
  });
  afterTest(() => closing.mockRestore());
  await vi.advanceTimersByTimeAsync(60_000);
  await exited.promise;
  expect(registry.current).toBe(snapshot);
  const next = registry.call("maintenance"),
    concurrent = registry.load();
  expect(workerOf(registry), "no replacement before termination settles").toBeUndefined();
  release.resolve();
  expect(await next).toEqual({ nextRunAt: 123 });
  expect(await concurrent).toEqual(snapshot);
  expect(worker.threadId).toBe(-1);
  expect(workerOf(registry)).not.toBe(worker);
  expect(closing).toHaveBeenCalledOnce();
});
