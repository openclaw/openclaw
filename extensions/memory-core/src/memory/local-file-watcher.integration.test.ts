import "openclaw/plugin-sdk/compiled-subprocess-testing";
import { AsyncLocalStorage } from "node:async_hooks";
import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { MessagePort, Worker } from "node:worker_threads";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it, vi } from "vitest";
import { LocalMemoryFileWatcher } from "./local-file-watcher.js";

const workers = vi.hoisted(() => [] as Worker[]);
const resources = vi.hoisted(() => ({ profile: "standard" as "standard" | "lean" }));
const leanHosts = vi.hoisted(() => [] as MessagePort[]);
vi.mock("openclaw/plugin-sdk/resource-profile", () => ({
  getResourceProfile: () => resources.profile,
}));
vi.mock("../remote/memory-watch.worker.js", async (original) => {
  const actual = await original<typeof import("../remote/memory-watch.worker.js")>();
  return {
    serveLocalMemoryWatches: (port: MessagePort) => {
      leanHosts.push(port);
      return actual.serveLocalMemoryWatches(port);
    },
  };
});
vi.mock("openclaw/plugin-sdk/process-runtime", async (original) => {
  const actual = await original<typeof import("openclaw/plugin-sdk/process-runtime")>();
  return {
    ...actual,
    createCpuTrackedWorker: (...args: Parameters<typeof actual.createCpuTrackedWorker>) => {
      const worker = actual.createCpuTrackedWorker(...args);
      workers.push(worker);
      return worker;
    },
  };
});

it("restores shared subscriptions after a worker crash and joins its final exit", async ({
  signal,
}) => {
  const wait = <T>(work: Promise<T>) => withinTest(work, signal);
  const waitForEdits = (edits: ReturnType<typeof createDeferred<void>>[]) =>
    wait(Promise.all(edits.map((edit) => edit.promise)));
  const state = await createOpenClawTestState({ label: "local-memory-worker" });
  const owners: LocalMemoryFileWatcher[] = [];
  const unavailable = vi.fn();
  const mode = process.versions.bun ? "poll" : "events";
  vi.stubEnv("CHOKIDAR_USEPOLLING", mode === "poll" ? "true" : "false");
  vi.stubEnv("CHOKIDAR_INTERVAL", "40");
  vi.stubEnv("FS_SAFE_NATIVE_MODE", "require");
  try {
    const memory = path.join(state.workspaceDir, "memory");
    const note = path.join(memory, "note.md");
    const extraRoot = state.path("extra");
    const extraFiles = [path.join(extraRoot, "first.md"), path.join(extraRoot, "second.md")];
    await fs.mkdir(memory);
    await fs.mkdir(extraRoot);
    await fs.writeFile(note, "initial memory");
    await Promise.all(extraFiles.map((file) => fs.writeFile(file, "initial extra memory")));
    const firstEdits = [createDeferred<void>(), createDeferred<void>()];
    const recovered = [createDeferred<void>(), createDeferred<void>()];
    const gapEdits = [createDeferred<void>(), createDeferred<void>()];
    const extraEdits = [createDeferred<void>(), createDeferred<void>()];
    const sawFailure = [false, false];
    const survivingEdit = createDeferred<void>();
    const observed: string[][] = [[], []];
    const dirty = [vi.fn(), vi.fn()];
    for (const index of [0, 1]) {
      owners.push(
        new LocalMemoryFileWatcher({
          workspaceDir: state.workspaceDir,
          agentId: "main",
          runInBackgroundContext: AsyncLocalStorage.snapshot(),
          settings: {
            extraPaths: [extraFiles[index]!],
            multimodal: { enabled: false, modalities: [], maxFileBytes: 10485760 },
            sync: { watchDebounceMs: 0 },
          },
          onDirty: dirty[index],
          onUnavailable: unavailable,
          onState: (facts) => {
            sawFailure[index] ||= facts.health.some((entry) => entry.state === "unavailable");
            if (
              sawFailure[index] &&
              !facts.capacityDegraded &&
              facts.health.length > 0 &&
              facts.health.every((entry) => entry.state === "ready")
            ) {
              recovered[index]!.resolve();
            }
          },
          onChange: async () => {
            const afterRecovery = sawFailure[index] && !owners[index]!.capacityDegraded;
            const [contents, extra] = await Promise.all([
              fs.readFile(note, "utf8"),
              fs.readFile(extraFiles[index]!, "utf8"),
            ]);
            observed[index]!.push(contents, extra);
            if (contents === "first") {
              firstEdits[index]!.resolve();
            }
            if (index === 1 && extra === "survivor") {
              survivingEdit.resolve();
            }
            if (afterRecovery && contents === "outage" && extra === `gap:${index}`) {
              gapEdits[index]!.resolve();
            }
            if (extra === `restored:${index}`) {
              extraEdits[index]!.resolve();
            }
          },
        }),
      );
    }
    await wait(Promise.all(owners.map((owner) => owner.start())));
    expect(workers).toHaveLength(1);
    expect(workers[0]!.threadId).toBeGreaterThan(0);
    for (const owner of owners) {
      const health = owner.health();
      expect(health).toHaveLength(2);
      expect(
        health.every(
          (entry) =>
            (entry.state === "ready" || entry.state === "reconciling") &&
            entry.directories > 0 &&
            entry.mode === mode &&
            !entry.pollingFallback &&
            entry.failure === undefined,
        ),
        JSON.stringify({ health, capacityDegraded: owner.capacityDegraded }),
      ).toBe(true);
      expect(owner.capacityDegraded).toBe(false);
    }
    expect(unavailable).not.toHaveBeenCalled();
    await fs.writeFile(note, "first");
    await waitForEdits(firstEdits);
    expect(dirty.every((callback) => callback.mock.calls.length > 0)).toBe(true);

    const originalWorker = workers[0]!;
    originalWorker.once("exit", () => {
      writeFileSync(note, "outage");
      for (const [index, file] of extraFiles.entries()) {
        writeFileSync(file, `gap:${index}`);
      }
    });
    await wait(originalWorker.terminate());
    expect(originalWorker.threadId).toBe(-1);
    for (const owner of owners) {
      expect(owner.capacityDegraded).toBe(true);
      expect(owner.health().every((entry) => entry.state === "unavailable")).toBe(true);
    }
    expect(unavailable).toHaveBeenCalledTimes(2);
    await waitForEdits([...recovered, ...gapEdits]);
    expect(workers).toHaveLength(2);
    const replacementWorker = workers[1]!;
    expect(replacementWorker.threadId).toBeGreaterThan(0);
    for (const [index, file] of extraFiles.entries()) {
      await fs.writeFile(file, `restored:${index}`);
      await wait(extraEdits[index]!.promise);
    }

    await wait(owners[0]!.close());
    const closedCallbacks = observed[0]!.length;
    expect(replacementWorker.threadId).toBeGreaterThan(0);
    await fs.writeFile(extraFiles[1]!, "survivor");
    await wait(survivingEdit.promise);
    expect(observed[0]).toHaveLength(closedCallbacks);
    expect(observed[1]).toContain("survivor");
    await wait(owners[1]!.close());
    expect(replacementWorker.threadId).toBe(-1);
    expect(workers).toHaveLength(2);
    expect(unavailable).toHaveBeenCalledTimes(2);
  } finally {
    const closing = Promise.allSettled(owners.map((owner) => owner.close()));
    try {
      await wait(closing);
    } finally {
      await Promise.all(workers.splice(0).map((worker) => worker.terminate()));
      await closing;
      vi.unstubAllEnvs();
      await state.cleanup();
    }
  }
});

it("serves lean memory watches without a worker and delivers edits", async ({ signal }) => {
  const wait = <T>(work: Promise<T>) => withinTest(work, signal);
  const state = await createOpenClawTestState({ label: "local-memory-lean" });
  const mode = process.versions.bun ? "poll" : "events";
  vi.stubEnv("CHOKIDAR_USEPOLLING", mode === "poll" ? "true" : "false");
  vi.stubEnv("CHOKIDAR_INTERVAL", "40");
  vi.stubEnv("FS_SAFE_NATIVE_MODE", "require");
  resources.profile = "lean";
  const memory = path.join(state.workspaceDir, "memory");
  const note = path.join(memory, "note.md");
  const edited = createDeferred<void>();
  const unavailable = vi.fn();
  const owner = new LocalMemoryFileWatcher({
    workspaceDir: state.workspaceDir,
    agentId: "main",
    runInBackgroundContext: AsyncLocalStorage.snapshot(),
    settings: {
      extraPaths: [],
      multimodal: { enabled: false, modalities: [], maxFileBytes: 10485760 },
      sync: { watchDebounceMs: 0 },
    },
    onUnavailable: unavailable,
    onChange: async () => {
      if ((await fs.readFile(note, "utf8")) === "edited") {
        edited.resolve();
      }
    },
  });
  try {
    await fs.mkdir(memory);
    await fs.writeFile(note, "initial");
    await wait(owner.start());
    expect(workers).toHaveLength(0);
    expect(owner.capacityDegraded).toBe(false);
    expect(
      owner.health().every((entry) => entry.state === "ready" || entry.state === "reconciling"),
    ).toBe(true);
    await fs.writeFile(note, "edited");
    await wait(edited.promise);
    await wait(owner.close());
    expect(workers).toHaveLength(0);
    expect(unavailable).not.toHaveBeenCalled();
  } finally {
    resources.profile = "standard";
    await wait(owner.close());
    await Promise.all(workers.splice(0).map((worker) => worker.terminate()));
    vi.unstubAllEnvs();
    await state.cleanup();
  }
});

it("recovers a failed lean watch host and releases its watches", async ({ signal }) => {
  const wait = <T>(work: Promise<T>) => withinTest(work, signal);
  const state = await createOpenClawTestState({ label: "local-memory-lean-recovery" });
  const mode = process.versions.bun ? "poll" : "events";
  vi.stubEnv("CHOKIDAR_USEPOLLING", mode === "poll" ? "true" : "false");
  vi.stubEnv("CHOKIDAR_INTERVAL", "40");
  vi.stubEnv("FS_SAFE_NATIVE_MODE", "require");
  resources.profile = "lean";
  leanHosts.splice(0);
  const watchResources = () =>
    process
      .getActiveResourcesInfo()
      .filter((kind) => kind === "FSEventWrap" || kind === "StatWatcher" || kind === "MessagePort")
      .toSorted();
  const before = watchResources();
  const memory = path.join(state.workspaceDir, "memory");
  const note = path.join(memory, "note.md");
  const trace: string[] = [];
  const indexed = new Map(
    ["first", "outage", "after"].map((contents) => [contents, createDeferred<void>()]),
  );
  const notified = createDeferred<void>();
  const recovered = createDeferred<void>();
  let health = "";
  const owner = new LocalMemoryFileWatcher({
    workspaceDir: state.workspaceDir,
    agentId: "main",
    runInBackgroundContext: AsyncLocalStorage.snapshot(),
    settings: {
      extraPaths: [],
      multimodal: { enabled: false, modalities: [], maxFileBytes: 10485760 },
      sync: { watchDebounceMs: 0 },
    },
    onState: (facts) => {
      const next = facts.health.some((entry) => entry.state === "unavailable")
        ? "unavailable"
        : facts.health.length > 0 && facts.health.every((entry) => entry.state === "ready")
          ? "ready"
          : health;
      if (next !== health) {
        health = next;
        trace.push(`health:${next}`);
        if (next === "ready" && trace.includes("health:unavailable")) {
          recovered.resolve();
        }
      }
    },
    onUnavailable: () => {
      trace.push("notified:unavailable");
      notified.resolve();
    },
    onChange: async () => {
      const contents = await fs.readFile(note, "utf8");
      if (indexed.has(contents) && !trace.includes(`change:${contents}`)) {
        trace.push(`change:${contents}`);
        indexed.get(contents)!.resolve();
      }
    },
  });
  try {
    await fs.mkdir(memory);
    await fs.writeFile(note, "initial");
    await wait(owner.start());
    expect(leanHosts.length).toBe(1);
    await fs.writeFile(note, "first");
    await wait(indexed.get("first")!.promise);

    leanHosts[0]!.close();
    await wait(notified.promise);
    expect(owner.capacityDegraded).toBe(true);
    expect(owner.health().every((entry) => entry.state === "unavailable")).toBe(true);
    await fs.writeFile(note, "outage");
    await wait(Promise.all([recovered.promise, indexed.get("outage")!.promise]));
    expect(leanHosts.length).toBe(2);
    expect(owner.capacityDegraded).toBe(false);
    await fs.writeFile(note, "after");
    await wait(indexed.get("after")!.promise);
    await wait(owner.close());

    expect(workers).toHaveLength(0);
    expect(trace.filter((entry) => entry === "notified:unavailable")).toHaveLength(1);
    const position = (entry: string) => trace.indexOf(entry);
    expect(position("change:first")).toBeLessThan(position("health:unavailable"));
    expect(position("health:unavailable")).toBeLessThan(position("notified:unavailable"));
    expect(position("notified:unavailable")).toBeLessThan(trace.lastIndexOf("health:ready"));
    expect(position("notified:unavailable")).toBeLessThan(position("change:outage"));
    expect(position("change:outage")).toBeLessThan(position("change:after"));
    await vi.waitFor(() => expect(watchResources()).toEqual(before));
  } finally {
    resources.profile = "standard";
    await wait(owner.close());
    leanHosts.splice(0);
    vi.unstubAllEnvs();
    await state.cleanup();
  }
});

it("moves lean memory watches to the worker once one covers extraPaths", async ({ signal }) => {
  const wait = <T>(work: Promise<T>) => withinTest(work, signal);
  const state = await createOpenClawTestState({ label: "local-memory-lean-extra" });
  const mode = process.versions.bun ? "poll" : "events";
  vi.stubEnv("CHOKIDAR_USEPOLLING", mode === "poll" ? "true" : "false");
  vi.stubEnv("CHOKIDAR_INTERVAL", "40");
  vi.stubEnv("FS_SAFE_NATIVE_MODE", "require");
  resources.profile = "lean";
  leanHosts.splice(0);
  const memory = path.join(state.workspaceDir, "memory");
  const note = path.join(memory, "note.md");
  const extra = state.path("extra.md");
  const unavailable = vi.fn();
  const seen: string[][] = [[], []];
  const waiters = new Map<string, ReturnType<typeof createDeferred<void>>>();
  const expectSeen = (index: number, contents: string) => {
    const key = `${index}:${contents}`;
    const waiter = waiters.get(key) ?? createDeferred<void>();
    waiters.set(key, waiter);
    if (seen[index]!.includes(contents)) {
      waiter.resolve();
    }
    return wait(waiter.promise);
  };
  const owner = (index: number, extraPaths: string[], file: string) =>
    new LocalMemoryFileWatcher({
      workspaceDir: state.workspaceDir,
      agentId: "main",
      runInBackgroundContext: AsyncLocalStorage.snapshot(),
      settings: {
        extraPaths,
        multimodal: { enabled: false, modalities: [], maxFileBytes: 10485760 },
        sync: { watchDebounceMs: 0 },
      },
      onUnavailable: unavailable,
      onChange: async () => {
        const contents = await fs.readFile(file, "utf8");
        seen[index]!.push(contents);
        waiters.get(`${index}:${contents}`)?.resolve();
      },
    });
  const owners = [owner(0, [], note), owner(1, [extra], extra)];
  try {
    await fs.mkdir(memory);
    await fs.writeFile(note, "initial");
    await fs.writeFile(extra, "initial");
    await wait(owners[0]!.start());
    expect(leanHosts.length).toBe(1);
    expect(workers).toHaveLength(0);
    await fs.writeFile(note, "in-thread");
    await expectSeen(0, "in-thread");

    await wait(owners[1]!.start());
    expect(workers).toHaveLength(1);
    expect(workers[0]!.threadId).toBeGreaterThan(0);
    expect(leanHosts.length).toBe(1);
    await fs.writeFile(note, "moved");
    await fs.writeFile(extra, "extra");
    await Promise.all([expectSeen(0, "moved"), expectSeen(1, "extra")]);
    for (const entry of owners) {
      expect(entry.capacityDegraded).toBe(false);
      expect(
        entry.health().every((item) => item.state === "ready" || item.state === "reconciling"),
      ).toBe(true);
    }

    await wait(owners[1]!.close());
    await fs.writeFile(note, "after-extra-close");
    await expectSeen(0, "after-extra-close");
    await wait(owners[0]!.close());
    expect(workers[0]!.threadId).toBe(-1);
    expect(workers).toHaveLength(1);
    expect(leanHosts.length).toBe(1);
    expect(unavailable).not.toHaveBeenCalled();
  } finally {
    resources.profile = "standard";
    await wait(Promise.allSettled(owners.map((entry) => entry.close())));
    await Promise.all(workers.splice(0).map((worker) => worker.terminate()));
    leanHosts.splice(0);
    vi.unstubAllEnvs();
    await state.cleanup();
  }
});

it("starts lean memory watches with extraPaths on the worker", async ({ signal }) => {
  const wait = <T>(work: Promise<T>) => withinTest(work, signal);
  const state = await createOpenClawTestState({ label: "local-memory-lean-extra-first" });
  const mode = process.versions.bun ? "poll" : "events";
  vi.stubEnv("CHOKIDAR_USEPOLLING", mode === "poll" ? "true" : "false");
  vi.stubEnv("CHOKIDAR_INTERVAL", "40");
  vi.stubEnv("FS_SAFE_NATIVE_MODE", "require");
  resources.profile = "lean";
  leanHosts.splice(0);
  const extra = state.path("extra.md");
  const edited = createDeferred<void>();
  const owner = new LocalMemoryFileWatcher({
    workspaceDir: state.workspaceDir,
    agentId: "main",
    runInBackgroundContext: AsyncLocalStorage.snapshot(),
    settings: {
      extraPaths: [extra],
      multimodal: { enabled: false, modalities: [], maxFileBytes: 10485760 },
      sync: { watchDebounceMs: 0 },
    },
    onUnavailable: vi.fn(),
    onChange: async () => {
      if ((await fs.readFile(extra, "utf8")) === "edited") {
        edited.resolve();
      }
    },
  });
  try {
    await fs.mkdir(path.join(state.workspaceDir, "memory"));
    await fs.writeFile(extra, "initial");
    await wait(owner.start());
    expect(workers).toHaveLength(1);
    expect(leanHosts.length).toBe(0);
    await fs.writeFile(extra, "edited");
    await wait(edited.promise);
    await wait(owner.close());
    expect(workers[0]!.threadId).toBe(-1);
  } finally {
    resources.profile = "standard";
    await wait(owner.close());
    await Promise.all(workers.splice(0).map((worker) => worker.terminate()));
    leanHosts.splice(0);
    vi.unstubAllEnvs();
    await state.cleanup();
  }
});
