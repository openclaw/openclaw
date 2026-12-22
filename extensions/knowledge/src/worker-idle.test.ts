import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { StoreRuntime } from "./store-runtime.js";
import { createVault } from "./test-support.js";

it("removes cancelled queued work and serves interactive work before background reads", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-lane-")),
    { config } = await createVault(base),
    runtime = new StoreRuntime(config),
    entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  onTestFinished(async () => {
    release.resolve();
    await runtime.retire();
    await fs.rm(base, { recursive: true, force: true });
  });
  const access = { assertCurrent() {} };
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
