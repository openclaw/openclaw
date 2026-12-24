import fs from "node:fs/promises";
import path from "node:path";
import type { Worker } from "node:worker_threads";
import { loadPluginInstanceForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as fixtures from "./manager-index.test-support.js";

const idleTimers = vi.hoisted(() => {
  const recorded: Array<{ ms: number; fire: () => void }> = [];
  const schedule = globalThis.setTimeout;
  globalThis.setTimeout = Object.assign((handler: () => void, ms: number) => {
    if (ms >= 30_000) {
      recorded.push({ ms, fire: handler });
    }
    return schedule(handler, ms);
  }, schedule) as typeof setTimeout;
  return { recorded, restore: () => (globalThis.setTimeout = schedule) };
});
const managers = await import("./index.js");
const { paths, createConfig, getFreshManager } = fixtures.createManagerIndexFixture(managers);

const readers = new Set<Worker>();
let started = 0;
const observe = (worker: Worker) => {
  started += 1;
  worker.on("message", (message: { value?: { kind?: string } } | null) => {
    if (["curated", "index-state", "keyword"].includes(message?.value?.kind ?? "")) {
      readers.add(worker);
    }
  });
  worker.once("exit", () => readers.delete(worker));
};
beforeAll(() => {
  process.on("worker", observe);
});
afterAll(() => {
  process.off("worker", observe);
  idleTimers.restore();
});
async function indexedManager() {
  await fs.writeFile(
    path.join(paths.workspace, "MEMORY.md"),
    "- Call the riverside hall first. <!-- trigger: riverside hall --> <!-- importance: 8 -->\n",
  );
  const manager = await getFreshManager(createConfig({ provider: "none", sources: ["memory"] }));
  await manager.sync({ reason: "baseline", force: true });
  return manager;
}

function lookUp(manager: Awaited<ReturnType<typeof indexedManager>>, signal?: AbortSignal) {
  const found = manager.search("riverside hall", {
    lexicalOnly: true,
    minScore: 0,
    purpose: "trigger-recall",
    signal,
    sources: ["memory"],
  });
  return { found, candidates: manager.listTriggerCandidates() };
}

it("keeps the worker of a lookup that missed its deadline for the next lookup", async () => {
  const manager = await indexedManager();
  const before = started;
  const deadline = new AbortController();
  process.once("worker", () => deadline.abort(new Error("lookup deadline")));

  const missed = lookUp(manager, deadline.signal);
  await expect(missed.found).rejects.toThrow("lookup deadline");
  await expect(missed.candidates).resolves.toHaveLength(1);

  await expect(lookUp(manager).found).resolves.toHaveLength(1);
  expect(started - before).toBe(1);
});

it("answers a trigger lookup with the same worker after an idle gap", async () => {
  const manager = await indexedManager();
  await expect(lookUp(manager).found).resolves.toHaveLength(1);
  const [reader] = readers;
  const dayMs = 24 * 60 * 60_000;
  for (const timer of idleTimers.recorded.filter(({ ms }) => ms <= dayMs)) {
    timer.fire();
  }
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 1_000);
  });

  const { found, candidates } = lookUp(manager);

  await expect(found).resolves.toHaveLength(1);
  await expect(candidates).resolves.toHaveLength(1);
  expect([...readers]).toEqual([reader]);
});

it("stops the kept worker when the plugin is disposed", async () => {
  const manager = await indexedManager();
  await expect(lookUp(manager).found).resolves.toHaveLength(1);
  expect(readers.size).toBe(1);

  const plugin = await loadPluginInstanceForTest({
    config: {
      plugins: { enabled: true, allow: ["memory-core"], slots: { memory: "memory-core" } },
    },
    pluginId: "memory-core",
  });
  await plugin.dispose();

  await vi.waitFor(() => expect(readers.size).toBe(0));
});
