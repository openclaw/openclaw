import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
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
  return recorded;
});
const managers = await import("./index.js");

describe("memory manager trigger recall after an idle gap", () => {
  const { paths, createConfig, getFreshManager } = fixtures.createManagerIndexFixture(managers);

  it("reads trigger rules without starting another worker", async () => {
    await fs.writeFile(
      path.join(paths.workspace, "MEMORY.md"),
      "- Call the riverside hall first. <!-- trigger: riverside hall --> <!-- importance: 8 -->\n",
    );
    const manager = await getFreshManager(createConfig({ provider: "none", sources: ["memory"] }));
    await manager.sync({ reason: "baseline", force: true });
    const lookUp = async () => {
      expect(await manager.listTriggerCandidates()).toHaveLength(1);
      await manager.search("riverside hall", { lexicalOnly: true, purpose: "trigger-recall" });
    };
    await lookUp();
    for (const timer of idleTimers.filter(({ ms }) => ms <= 10 * 60_000)) {
      timer.fire();
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 2_000);
    });
    const started: unknown[] = [];
    const observe = (worker: unknown) => started.push(worker);
    process.on("worker", observe);
    try {
      await lookUp();
    } finally {
      process.off("worker", observe);
    }
    expect(started).toEqual([]);
  });
});
