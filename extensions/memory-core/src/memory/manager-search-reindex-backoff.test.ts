import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  MEMORY_CHUNKING_VERSION,
  resolveMemorySearchStaleness,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { describe, expect, it, vi } from "vitest";
import {
  createManagerIndexFixture,
  memoryIndexFixtureWriter,
  readPublishedSessionIndex,
} from "./manager-index.test-support.js";

const memory = await import("./index.js");

describe("memory maintenance reindex backoff", () => {
  const fixture = createManagerIndexFixture(memory);
  const oldChunking =
    "UPDATE memory_index_meta SET value = json_set(value, '$.chunkingVersion', 0) WHERE key = 'memory_index_meta_v1'";
  async function baseline(provider = "openai") {
    const manager = await fixture.getPersistentManager(
      fixture.createConfig({ provider, sources: ["memory"], minScore: 0, cacheEnabled: false }),
    );
    await manager.sync({ reason: "baseline", force: true });
    return manager;
  }
  function clock() {
    const time = { now: Date.now() };
    vi.spyOn(Date, "now").mockImplementation(() => time.now);
    vi.spyOn(performance, "now").mockImplementation(() => time.now);
    return time;
  }
  const reviseMemory = (revision: string) =>
    fs.writeFile(
      path.join(fixture.paths.memory, "2026-01-12.md"),
      `# Log\nZebra memory line, ${revision} revision.`,
    );
  function failEmbedding(message: string) {
    const embedding = vi.fn(async () => {});
    fixture.provider.beforeEmbedBatch = embedding;
    fixture.provider.embedBatchPermanentFailure = new Error(message);
    return embedding;
  }

  it.each(["openai", "auto"])("backs off failed rebuilds (%s)", async (provider) => {
    const manager = await baseline(provider);
    const fields = manager as unknown as {
      syncPublishedIndexInBackground(params: { reason: string }): Promise<void>;
      awaitManagerIdle(): Promise<void>;
      scheduleSessionIndexPass(): void;
    };
    const schedules = vi.spyOn(fields, "scheduleSessionIndexPass");
    memoryIndexFixtureWriter(manager).exec(oldChunking);
    await reviseMemory("first");
    const time = clock();
    const embedding = failEmbedding("full rebuild failed");
    await expect(manager.sync({ force: true })).rejects.toThrow("full rebuild failed");
    expect(embedding).toHaveBeenCalledTimes(1);
    const searchPublished = async (attempts?: number) => {
      const results = await manager.search("zebra", { minScore: 0 });
      expect(results.some((entry) => entry.path === "memory/2026-01-12.md")).toBe(true);
      await fields.awaitManagerIdle();
      if (attempts !== undefined) {
        expect(embedding).toHaveBeenCalledTimes(attempts);
      }
    };

    for (const delay of [30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000]) {
      const attempts = embedding.mock.calls.length;
      await searchPublished(attempts);
      expect(manager.status().lastSyncError).toContain("full rebuild failed");
      time.now += delay - 1;
      const before = schedules.mock.calls.length;
      await searchPublished();
      await vi.waitFor(
        () => expect(schedules.mock.calls.length).toBeGreaterThanOrEqual(before + 2),
        {
          timeout: 10_000,
        },
      );
      await fields.awaitManagerIdle();
      expect(embedding).toHaveBeenCalledTimes(attempts);
      time.now += 1;
      await manager.search("zebra", { minScore: 0 });
      await vi.waitFor(() => expect(embedding).toHaveBeenCalledTimes(attempts + 1), {
        timeout: 30_000,
      });
      await fields.awaitManagerIdle();
    }

    fixture.provider.embedBatchPermanentFailure = null;
    time.now += 1_800_000;
    await vi.waitFor(
      async () => {
        await searchPublished();
        expect(manager.status().lastSyncError).toBeUndefined();
      },
      { timeout: 30_000, interval: 50 },
    );
    await reviseMemory("second");
    fixture.provider.embedBatchPermanentFailure = new Error("next rebuild failed");
    await expect(manager.sync({ force: true })).rejects.toThrow("next rebuild failed");
    const attempts = embedding.mock.calls.length;
    time.now += 30_000;
    await fields.syncPublishedIndexInBackground({ reason: "reconcile" }).catch(() => undefined);
    expect(embedding).toHaveBeenCalledTimes(attempts + 1);
  });

  it.each(["missing", "older chunking"])(
    "cools down %s identity but permits CLI repair",
    async (identity) => {
      const manager = await baseline();
      memoryIndexFixtureWriter(manager).exec(
        identity === "missing"
          ? "DELETE FROM memory_index_meta WHERE key = 'memory_index_meta_v1'"
          : oldChunking,
      );
      await reviseMemory("repair");
      const time = clock();
      const embedding = failEmbedding("identity rebuild failed");
      const searchAndSettle = async () => {
        await manager.search("zebra");
        await (manager as unknown as { awaitManagerIdle(): Promise<void> }).awaitManagerIdle();
      };
      const maintenance = vi.spyOn(
        manager as unknown as { syncPublishedIndexInBackground(): Promise<void> },
        "syncPublishedIndexInBackground",
      );
      await manager.search("zebra");
      await vi.waitFor(() => expect(embedding).toHaveBeenCalledTimes(1), { timeout: 30_000 });
      await searchAndSettle();
      await searchAndSettle();
      expect(embedding).toHaveBeenCalledTimes(1);
      expect(maintenance).toHaveBeenCalledTimes(identity === "missing" ? 0 : 1);
      expect(manager.status().lastSyncError).toContain("identity rebuild failed");

      time.now += 29_000;
      await expect(manager.sync({ reason: "cli" })).rejects.toThrow("identity rebuild failed");
      expect(embedding).toHaveBeenCalledTimes(2);
      time.now += 1_000;
      await searchAndSettle();
      expect(embedding).toHaveBeenCalledTimes(2);

      fixture.provider.embedBatchPermanentFailure = null;
      await manager.sync({ reason: "cli" });
      expect(embedding).toHaveBeenCalledTimes(3);
      expect(manager.status().lastSyncError).toBeUndefined();
      expect(await manager.search("zebra")).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: "memory/2026-01-12.md" })]),
      );
    },
  );

  it("serves an upgraded semantic index while a recovered optional provider rebuilds", async () => {
    const manager = await fixture.getPersistentManager(
      fixture.createConfig({
        provider: "auto",
        sources: ["memory"],
        minScore: 0,
        cacheEnabled: false,
      }),
    );
    const fields = manager as unknown as {
      awaitManagerIdle(): Promise<void>;
      syncPublishedIndexInBackground(): Promise<void>;
    };
    const hit = expect.arrayContaining([expect.objectContaining({ path: "memory/2026-01-12.md" })]);
    const time = clock();
    await manager.sync({ reason: "baseline", force: true });
    failEmbedding("provider outage");
    const indexedModel = () =>
      memoryIndexFixtureWriter(manager)
        .prepare(
          "SELECT json_extract(value, '$.model') AS model, json_extract(value, '$.chunkingVersion') AS version FROM memory_index_meta WHERE key = 'memory_index_meta_v1'",
        )
        .get();
    expect(indexedModel()).toMatchObject({ model: "mock-embed" });
    memoryIndexFixtureWriter(manager).exec(oldChunking);
    await reviseMemory("recovery");
    const guidance = () => resolveMemorySearchStaleness(manager.status(), "main");
    const rebuilding = {
      warning: expect.stringContaining("rebuild is in progress"),
      action: "Retry the search after the rebuild finishes.",
    };
    const failed = { warning: expect.stringContaining("repair failed: provider outage") };
    const maintenance = vi.spyOn(fields, "syncPublishedIndexInBackground");
    expect(await manager.search("zebra")).toEqual(hit);
    await vi.waitFor(() => expect(maintenance).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    await fields.awaitManagerIdle();
    expect(await manager.search("zebra")).toEqual(hit);
    await fields.awaitManagerIdle();
    expect(guidance()).toMatchObject(failed);
    expect(maintenance).toHaveBeenCalledTimes(1);
    expect(indexedModel()).toMatchObject({ model: "mock-embed", version: 0 });

    const release = createDeferred<void>();
    const embedding = vi.fn(() => release.promise);
    fixture.provider.embedBatchPermanentFailure = null;
    fixture.provider.beforeEmbedBatch = embedding;
    time.now += 30_000;
    const debug = vi.fn();
    let results: Awaited<ReturnType<typeof manager.search>> | undefined;
    const search = manager.search("zebra", { onDebug: debug }).then((found) => {
      results = found;
    });
    try {
      await vi.waitFor(() => expect(results).toEqual(hit), { timeout: 10_000 });
      expect(debug).toHaveBeenCalledWith(
        expect.objectContaining({
          embeddingBootstrap: expect.objectContaining({
            reason: expect.stringContaining("until the memory index rebuild finishes"),
          }),
        }),
      );
      await vi.waitFor(() => expect(embedding).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      expect(await manager.search("zebra")).toEqual(hit);
      expect(guidance()).toMatchObject(rebuilding);
      expect(manager.status().lastSyncError).toContain("provider outage");
      expect(maintenance).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      await search;
    }
    await vi.waitFor(
      async () => {
        expect(await manager.search("recovery revision")).toEqual(hit);
        expect(manager.status().custom).toMatchObject({
          searchMode: "hybrid",
          indexIdentity: { status: "valid" },
        });
        expect(guidance()).toBeNull();
      },
      { timeout: 30_000, interval: 50 },
    );
    expect(embedding).toHaveBeenCalledTimes(1);
    expect(maintenance).toHaveBeenCalledTimes(2);
    expect(indexedModel()).toMatchObject({ model: "mock-embed" });
  });

  it("keeps the failure cause visible while a deferred upgrade stays blocked", async () => {
    const cfg = fixture.createConfig({
      provider: "auto",
      sources: ["memory"],
      minScore: 0,
      cacheEnabled: false,
    });
    let manager = await fixture.getPersistentManager(cfg);
    await manager.sync({ reason: "baseline", force: true });
    memoryIndexFixtureWriter(manager).exec(oldChunking);
    await manager.close();
    await memory.closeAllMemorySearchManagers();
    const unavailable = Promise.reject(new Error("No API key found"));
    unavailable.catch(() => {});
    fixture.provider.providerInitGate = unavailable;
    const time = clock();
    manager = await fixture.getFreshManager(cfg);
    const guidance = () => resolveMemorySearchStaleness(manager.status(), "main")?.warning;
    const settle = () =>
      (manager as unknown as { awaitManagerIdle(): Promise<void> }).awaitManagerIdle();
    expect(await manager.search("zebra")).not.toEqual([]);
    await vi.waitFor(() => expect(manager.status().lastSyncError).toBeTruthy(), {
      timeout: 10_000,
    });
    await settle();
    const seen: Array<string | undefined> = [];
    for (let round = 0; round < 6; round += 1) {
      expect(await manager.search("zebra")).not.toEqual([]);
      seen.push(guidance());
      if (round % 2) {
        await settle();
        time.now += 31_000;
      }
    }
    expect(seen).toEqual(seen.map(() => expect.stringContaining("is configured but unavailable")));
  });

  it("builds the first index on search after background passes fail in an outage", async () => {
    const time = clock();
    failEmbedding("provider outage");
    const manager = await fixture.getPersistentManager(
      fixture.createConfig({
        provider: "auto",
        sources: ["memory"],
        minScore: 0,
        cacheEnabled: false,
      }),
    );
    const fields = manager as unknown as {
      syncPublishedIndexInBackground(params: { reason: string }): Promise<void>;
    };
    for (let pass = 0; pass < 3; pass += 1) {
      await expect(fields.syncPublishedIndexInBackground({ reason: "reconcile" })).rejects.toThrow(
        "provider outage",
      );
      time.now += 300_000;
    }
    await expect(fields.syncPublishedIndexInBackground({ reason: "reconcile" })).rejects.toThrow(
      "provider outage",
    );
    time.now += 31_000;
    expect(await manager.search("zebra")).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "memory/2026-01-12.md" })]),
    );
  });

  it("repairs changed folders on search after background passes fail in an outage", async () => {
    const extra = path.join(path.dirname(fixture.paths.memory), "extra-notes");
    await fs.mkdir(extra, { recursive: true });
    await fs.writeFile(path.join(extra, "extra.md"), "# Extra\nQuokka extra line.");
    const config = (extraPaths: string[]) =>
      fixture.createConfig({
        provider: "auto",
        sources: ["memory"],
        minScore: 0,
        cacheEnabled: false,
        extraPaths,
      });
    let manager = await fixture.getPersistentManager(config([]));
    await manager.sync({ reason: "baseline", force: true });
    await manager.close();
    await memory.closeAllMemorySearchManagers();
    const time = clock();
    failEmbedding("provider outage");
    manager = await fixture.getFreshManager(config([extra]));
    const fields = manager as unknown as {
      syncPublishedIndexInBackground(params: { reason: string }): Promise<void>;
    };
    for (let pass = 0; pass < 4; pass += 1) {
      time.now += 300_000;
      await expect(fields.syncPublishedIndexInBackground({ reason: "reconcile" })).rejects.toThrow(
        "provider outage",
      );
    }
    fixture.provider.embedBatchPermanentFailure = null;
    time.now += 31_000;
    const results = await manager.search("quokka");
    expect(results.some((entry) => entry.path.endsWith("extra.md"))).toBe(true);
    expect(manager.status().custom).toMatchObject({ indexIdentity: { status: "valid" } });
  });

  it("finishes a keyword-only upgrade with current notes during an outage", async () => {
    const cfg = fixture.createConfig({
      provider: "auto",
      sources: ["memory"],
      minScore: 0,
      cacheEnabled: false,
    });
    const time = clock();
    failEmbedding("provider outage");
    let manager = await fixture.getPersistentManager(cfg);
    expect(await manager.search("zebra")).not.toEqual([]);
    memoryIndexFixtureWriter(manager).exec(oldChunking);
    await manager.close();
    await memory.closeAllMemorySearchManagers();
    await reviseMemory("quokka");
    manager = await fixture.getFreshManager(cfg);
    await manager.search("quokka");
    for (let round = 0; round < 3; round += 1) {
      const results = await manager.search("quokka");
      expect(results.some((entry) => entry.snippet.includes("quokka"))).toBe(true);
      time.now += 31_000;
    }
    expect(
      memoryIndexFixtureWriter(manager)
        .prepare(
          "SELECT json_extract(value, '$.model') AS model, json_extract(value, '$.chunkingVersion') AS version FROM memory_index_meta WHERE key = 'memory_index_meta_v1'",
        )
        .get(),
    ).toMatchObject({ model: "fts-only", version: MEMORY_CHUNKING_VERSION });
  });

  it.each([false, true])(
    "rebuilds an older sessions-only index after one search (reopened=%s)",
    async (reopened) => {
      const session = { sessionId: "sessions-only", sessionKey: "agent:main:chat:sessions-only" };
      const cfg = fixture.createConfig({
        provider: "openai",
        sources: ["sessions"],
        sessionMemory: true,
        minScore: 0,
        cacheEnabled: false,
      });
      let manager = await fixture.getPersistentManager(cfg);
      await fixture.seedSessionTranscript({
        ...session,
        messages: [{ role: "user", timestamp: 1, content: "Amethyst upgrade marker." }],
      });
      await manager.sync({ reason: "baseline", force: true });
      memoryIndexFixtureWriter(manager).exec(oldChunking);
      if (reopened) {
        await manager.close();
        await memory.closeAllMemorySearchManagers();
        manager = await fixture.getFreshManager(cfg);
      }
      const hit = [expect.objectContaining({ source: "sessions" })];
      const scheduler = manager as unknown as {
        sessionRecoveryAt: number;
        scheduleSessionIndexPass(): void;
        syncPublishedIndexInBackground(): Promise<void>;
        awaitManagerIdle(): Promise<void>;
      };
      const maintenance = vi.spyOn(scheduler, "syncPublishedIndexInBackground");
      const runPeriodicPass = () => {
        scheduler.sessionRecoveryAt = 0;
        scheduler.scheduleSessionIndexPass();
      };
      const release = createDeferred<void>();
      fixture.provider.beforeEmbedBatch = () => release.promise;
      try {
        expect(await manager.search("amethyst")).toEqual(hit);
        expect(manager.status().custom?.indexIdentity).toMatchObject({ status: "mismatched" });
      } finally {
        release.resolve();
      }
      await vi.waitFor(
        () =>
          expect(
            memoryIndexFixtureWriter(manager)
              .prepare(
                "SELECT json_extract(value, '$.chunkingVersion') AS version FROM memory_index_meta WHERE key = 'memory_index_meta_v1'",
              )
              .get(),
          ).toMatchObject({ version: MEMORY_CHUNKING_VERSION }),
        { timeout: 30_000, interval: 50 },
      );
      if (reopened) {
        await scheduler.awaitManagerIdle();
        runPeriodicPass();
        await vi.waitFor(() => expect(scheduler.sessionRecoveryAt).toBeGreaterThan(0));
        await scheduler.awaitManagerIdle();
        expect(maintenance).toHaveBeenCalledTimes(1);
      }
      expect(await manager.search("amethyst")).toEqual(hit);
      expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
    },
  );

  async function reopenOldSessionsIndex(provider: string, model?: string, newLine?: string) {
    const config = {
      provider,
      sources: ["sessions" as const],
      sessionMemory: true,
      minScore: 0,
      cacheEnabled: false,
    };
    const original = await fixture.getPersistentManager(fixture.createConfig(config));
    await fixture.seedSessionTranscript({
      sessionId: "reopened",
      sessionKey: "agent:main:chat:reopened",
      messages: [{ role: "user", timestamp: 1, content: "Amethyst upgrade marker." }],
    });
    await original.sync({ reason: "baseline", force: true });
    memoryIndexFixtureWriter(original).exec(oldChunking);
    await original.close();
    await memory.closeAllMemorySearchManagers();
    if (newLine) {
      await fixture.seedSessionTranscript({
        sessionId: "reopened",
        sessionKey: "agent:main:chat:reopened",
        messages: [
          { role: "user", timestamp: 1, content: "Amethyst upgrade marker." },
          { role: "user", timestamp: 2, content: newLine },
        ],
      });
    }
    return await fixture.getFreshManager(
      fixture.createConfig({ ...config, ...(model ? { model } : {}) }),
    );
  }

  it.each(["memory", "sessions"] as const)(
    "waits out the backoff when %s change after a failed background upgrade",
    async (source) => {
      let manager;
      if (source === "memory") {
        manager = await baseline();
        memoryIndexFixtureWriter(manager).exec(oldChunking);
        await reviseMemory("first");
      } else {
        manager = await reopenOldSessionsIndex("openai", undefined, "Amethyst newer line.");
      }
      const settle = () =>
        (manager as unknown as { awaitManagerIdle(): Promise<void> }).awaitManagerIdle();
      const time = clock();
      const embedding = failEmbedding("provider outage");
      expect(await manager.search(source === "memory" ? "zebra" : "amethyst")).not.toEqual([]);
      await vi.waitFor(() => expect(manager.status().lastSyncError).toContain("provider outage"), {
        timeout: 10_000,
      });
      await settle();
      expect(embedding).toHaveBeenCalledTimes(1);

      const syncEdit = async () => {
        Reflect.set(manager, source === "memory" ? "dirty" : "sessionsDirty", true);
        await manager.sync({ reason: source === "memory" ? "watch" : "session-delta" });
      };
      if (source === "memory") {
        await reviseMemory("second");
      }
      time.now += 29_999;
      await syncEdit();
      expect(embedding).toHaveBeenCalledTimes(1);

      fixture.provider.embedBatchPermanentFailure = null;
      time.now += 1;
      await syncEdit();
      expect(embedding).toHaveBeenCalledTimes(2);
      expect(manager.status().custom).toMatchObject({ indexIdentity: { status: "valid" } });
    },
  );

  it.each(["no search", "a search after the pause", "a search during the pause"] as const)(
    "resumes an upgrade paused by an agent turn only for a search: %s",
    async (trigger) => {
      const manager = await reopenOldSessionsIndex("openai", undefined, "Amethyst newer line.");
      const fields = manager as unknown as {
        formatUpgradeRequested: boolean;
        sessionAgentBusy: boolean;
        sessionBackgroundIndexing: boolean;
        sessionPendingSince?: number;
        sessionLastActivity: number;
        reindexProgress?: { yielded: boolean };
        scheduleSessionIndexPass(): void;
        executeSourceSync(params: unknown): Promise<void>;
      };
      const indexVersion = () =>
        memoryIndexFixtureWriter(manager)
          .prepare(
            "SELECT json_extract(value, '$.chunkingVersion') AS version FROM memory_index_meta WHERE key = 'memory_index_meta_v1'",
          )
          .get();
      const runPass = () => {
        fields.sessionPendingSince = 0;
        fields.sessionLastActivity = -60_000;
        fields.scheduleSessionIndexPass();
      };
      const search = async () =>
        expect(await manager.search("amethyst")).toEqual([
          expect.objectContaining({ source: "sessions" }),
        ]);
      await vi.waitFor(() => expect(fields.sessionPendingSince).toBeDefined(), {
        timeout: 10_000,
      });
      fixture.provider.beforeEmbedBatch = async () => {
        fields.sessionAgentBusy = true;
        fixture.provider.beforeEmbedBatch = null;
      };
      const paused = createDeferred<boolean | undefined>();
      const executeSourceSync = fields.executeSourceSync.bind(manager);
      vi.spyOn(fields, "executeSourceSync").mockImplementationOnce(async (params) => {
        await executeSourceSync(params);
        paused.resolve(fields.reindexProgress?.yielded);
        if (trigger === "a search during the pause") {
          await search();
        }
      });
      runPass();
      expect(await paused.promise).toBe(true);
      if (trigger === "no search") {
        await vi.waitFor(() => expect(fields.sessionBackgroundIndexing).toBe(false));
        runPass();
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 500);
        });
        expect(indexVersion()).toMatchObject({ version: 0 });
        fields.sessionAgentBusy = false;
        runPass();
      } else if (trigger === "a search after the pause") {
        await vi.waitFor(() => expect(fields.sessionBackgroundIndexing).toBe(false));
        expect(indexVersion()).toMatchObject({ version: 0 });
        await search();
      }
      await vi.waitFor(
        () => expect(indexVersion()).toMatchObject({ version: MEMORY_CHUNKING_VERSION }),
        { timeout: 10_000, interval: 50 },
      );
      expect(fields.sessionAgentBusy).toBe(trigger !== "no search");
      await vi.waitFor(() => expect(fields.formatUpgradeRequested).toBe(false));
    },
  );

  it.each([undefined, "changed-model"])(
    "leaves an older sessions-only index for the next search (model=%s)",
    async (model) => {
      const manager = await reopenOldSessionsIndex("openai", model);
      const scheduler = manager as unknown as {
        sessionRecoveryAt: number;
        scheduleSessionIndexPass(): void;
        syncPublishedIndexInBackground(): Promise<void>;
        awaitManagerIdle(): Promise<void>;
      };
      const indexVersion = () =>
        memoryIndexFixtureWriter(manager)
          .prepare(
            "SELECT json_extract(value, '$.chunkingVersion') AS version FROM memory_index_meta WHERE key = 'memory_index_meta_v1'",
          )
          .get();
      const maintenance = vi.spyOn(scheduler, "syncPublishedIndexInBackground");
      scheduler.sessionRecoveryAt = 0;
      scheduler.scheduleSessionIndexPass();
      await vi.waitFor(() => expect(scheduler.sessionRecoveryAt).toBeGreaterThan(0));
      await scheduler.awaitManagerIdle();
      expect(maintenance).not.toHaveBeenCalled();
      expect(indexVersion()).toMatchObject({ version: 0 });

      expect(await manager.search("amethyst")).toEqual([
        expect.objectContaining({ source: "sessions" }),
      ]);
      await vi.waitFor(
        () => expect(indexVersion()).toMatchObject({ version: MEMORY_CHUNKING_VERSION }),
        { timeout: 30_000, interval: 50 },
      );
    },
  );

  it("attempts the announced rebuild when the model changed during a provider outage", async () => {
    const manager = await reopenOldSessionsIndex("auto", "changed-model");
    const fields = manager as unknown as {
      markEmbeddingBootstrapFailure(error: Error): void;
      awaitManagerIdle(): Promise<void>;
    };
    fields.markEmbeddingBootstrapFailure(new Error("provider outage"));
    failEmbedding("provider outage");
    const hit = [expect.objectContaining({ source: "sessions" })];
    const guidance = () => resolveMemorySearchStaleness(manager.status(), "main")?.warning;
    expect(await manager.search("amethyst")).toEqual(hit);
    expect(guidance()).toContain("rebuild is in progress");
    await vi.waitFor(() => expect(manager.status().lastSyncError).toBeTruthy(), {
      timeout: 10_000,
    });
    await fields.awaitManagerIdle();
    expect(guidance()).toContain("repair failed");
    expect(await manager.search("amethyst")).toEqual(hit);
  });

  it.each([false, true])("publishes queued sessions during backoff (force=%s)", async (force) => {
    const sessionId = "queued-cooldown";
    const sessionKey = `agent:main:chat:${sessionId}`;
    const session = { agentId: "main", sessionId, sessionKey };
    const manager = await fixture.getFreshManager(
      fixture.createConfig({
        provider: "openai",
        sources: ["sessions"],
        sessionMemory: true,
        cacheEnabled: false,
      }),
      "cli",
    );
    await manager.sync({ reason: "baseline", force: true });
    const seed = (timestamp: number, content: string) =>
      fixture.seedSessionTranscript({
        sessionId,
        sessionKey,
        messages: [{ role: "user", timestamp, content }],
      });
    await seed(1, "Amethyst queue marker.");
    const time = clock();
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    fixture.provider.beforeEmbedBatch = async () => {
      fixture.provider.beforeEmbedBatch = null;
      started.resolve();
      await release.promise;
      throw new Error("queued rebuild failed");
    };
    const rebuild = manager.sync({ force: true });
    const failed = expect(rebuild).rejects.toThrow("queued rebuild failed");
    await started.promise;
    const queued = manager.sync({
      reason: "queued-sessions",
      force,
      sessions: [session],
    });
    release.resolve();
    await failed;
    await queued;
    const fields = manager as unknown as { db: DatabaseSync };
    const expectPublished = (query: string) =>
      expect(
        readPublishedSessionIndex(fields.db, `sessions/main/${sessionId}.jsonl`, query).chunks,
      ).toHaveLength(1);
    expectPublished("amethyst");
    expect(manager.status().lastSyncError).toContain("queued rebuild failed");
    const embedding = vi.fn(async () => {});
    fixture.provider.beforeEmbedBatch = embedding;
    await seed(2, "Jade pending marker.");
    await manager.sync({ reason: "session-startup-catchup" });
    expect(embedding).not.toHaveBeenCalled();
    time.now += 30_000;
    await manager.sync({ reason: "session-startup-catchup" });
    expect(embedding).toHaveBeenCalledTimes(1);
    expect(manager.status().lastSyncError).toBeUndefined();
    expectPublished("jade");
  });
});
