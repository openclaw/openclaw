import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveSessionTranscriptsDirForAgent } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { setRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { deleteSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { publishSessionTranscriptUpdateByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as cpuRuntime from "./manager-cpu-worker-runtime.js";
import {
  createManagerIndexFixture,
  readPublishedSessionIndex,
} from "./manager-index.test-support.js";

const { activity } = await vi.hoisted(() => import("./agent-activity.test-support.js"));

const memoryIndex = await import("./index.js");

describe("memory session delta publication", () => {
  const fixture = createManagerIndexFixture(memoryIndex);
  const { createConfig, getFreshManager, seedSessionTranscript } = fixture;

  it("reads statistics only for changed sessions when it looks for missed updates", async () => {
    const sessionKey = (name: string) => `agent:main:chat:${name}`;
    const seed = (sessionId: string, content: string, key = sessionKey(sessionId)) =>
      seedSessionTranscript({
        sessionId,
        sessionKey: key,
        messages: [{ role: "user", timestamp: Date.now(), content }],
      });
    for (const name of ["quiet", "appended", "deleted", "restarted"]) {
      await seed(name, `missedproof ${name} original`);
    }
    const cfg = createConfig({ provider: "none", sources: ["sessions"], sessionMemory: true });
    const initial = await getFreshManager(cfg, "cli");
    await initial.sync({ reason: "cli", force: true });
    await initial.close();

    const statistics = vi.spyOn(cpuRuntime, "readMemoryTranscriptStatsInWorker");
    onTestFinished(() => statistics.mockRestore());
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const manager = await getFreshManager(cfg);
    onTestFinished(() => manager.close());
    const database = Reflect.get(manager, "db") as DatabaseSync;
    const indexed = () =>
      database
        .prepare(
          "SELECT path, text FROM memory_index_chunks WHERE source = 'sessions' ORDER BY path, start_line",
        )
        .all()
        .map((row) => `${basename(String(row.path), ".jsonl")}: ${String(row.text)}`);
    const settle = async () => {
      await (manager as unknown as { awaitManagerIdle(): Promise<void> }).awaitManagerIdle();
      expect(statistics).toHaveBeenCalled();
      const sessionIds = statistics.mock.calls.flatMap(([scopes]) =>
        scopes.map((scope) => scope.sessionId),
      );
      statistics.mockClear();
      return sessionIds;
    };
    const lookForMissedUpdates = async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      return settle();
    };
    const original = indexed();
    expect(original).toHaveLength(4);
    await expect(settle()).resolves.toEqual([]);

    await expect(lookForMissedUpdates()).resolves.toEqual([]);
    expect(indexed()).toEqual(original);

    await seed("appended", "missedproof appended later");
    await seed("added", "missedproof added");
    await seed("restarted-next", "missedproof restarted next", sessionKey("restarted"));
    await deleteSessionEntry({
      agentId: "main",
      sessionKey: sessionKey("deleted"),
      storePath: join(resolveSessionTranscriptsDirForAgent("main"), "sessions.json"),
    });
    const changed = await lookForMissedUpdates();
    expect(changed).toContain("appended");
    expect(changed).not.toContain("quiet");
    const current = indexed().join("\n");
    for (const text of ["quiet original", "appended original", "appended later", "added"]) {
      expect(current).toContain(`missedproof ${text}`);
    }
    expect(current).toContain("restarted: User: missedproof restarted original");
    expect(current).toContain("restarted-next: User: missedproof restarted next");
    expect(current).not.toContain("missedproof deleted");

    await expect(lookForMissedUpdates()).resolves.toEqual([]);
  });

  it("yields an interrupted pass and indexes every pending session after the next quiet period", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const manager = await getFreshManager(
      createConfig({ sources: ["sessions"], sessionMemory: true, cacheEnabled: true }),
    );
    onTestFinished(() => manager.close());
    await manager.sync({ reason: "initial", force: true });
    const database = Reflect.get(manager, "db") as DatabaseSync;
    const sessions = Array.from({ length: 9 }, (_, index) => ({
      sessionId: `resume-${index}`,
      sessionKey: `agent:main:chat:resume-${index}`,
    }));
    for (const session of sessions) {
      await seedSessionTranscript({
        ...session,
        messages: [
          {
            role: "user",
            timestamp: Date.now(),
            content: `resumeproof alpha ${session.sessionId}`,
          },
        ],
      });
      await publishSessionTranscriptUpdateByIdentity({ agentId: "main", ...session });
    }
    fixture.provider.beforeEmbedBatch = async () => {
      fixture.provider.beforeEmbedBatch = null;
      activity.listener?.(true);
    };
    const indexedPaths = () =>
      database
        .prepare("SELECT path FROM memory_index_sources WHERE source = 'sessions' ORDER BY path")
        .all();

    await vi.advanceTimersByTimeAsync(30_000);
    await (manager as unknown as { awaitManagerIdle(): Promise<void> }).awaitManagerIdle();
    expect(fixture.provider.embedBatchCalls).toBeGreaterThan(0);
    expect(indexedPaths()).toEqual([]);

    activity.listener?.(false);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(indexedPaths()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await (manager as unknown as { awaitManagerIdle(): Promise<void> }).awaitManagerIdle();
    expect(indexedPaths()).toEqual(
      sessions.map(({ sessionId }) => ({ path: `sessions/main/${sessionId}.jsonl` })),
    );
    expect(
      database
        .prepare(
          "SELECT path FROM memory_index_chunks_fts WHERE memory_index_chunks_fts MATCH ? ORDER BY path",
        )
        .all("resumeproof"),
    ).toEqual(indexedPaths());
    expect(manager.status().dirty).toBe(false);
  });

  it("keeps the published index when a background rebuild is interrupted", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const session = { sessionId: "rebuild", sessionKey: "agent:main:chat:rebuild" };
    await seedSessionTranscript({
      ...session,
      messages: [{ role: "user", timestamp: Date.now(), content: "stableproof original" }],
    });
    const manager = await getFreshManager(
      createConfig({ sources: ["sessions"], sessionMemory: true }),
    );
    onTestFinished(() => manager.close());
    await manager.sync({ reason: "initial", force: true });
    const database = Reflect.get(manager, "db") as DatabaseSync;
    const before = readPublishedSessionIndex(
      database,
      "sessions/main/rebuild.jsonl",
      "stableproof",
    );
    await seedSessionTranscript({
      ...session,
      messages: [{ role: "user", timestamp: Date.now(), content: "newproof appended" }],
    });
    Reflect.set(manager, "memoryFullRetryDirty", true);
    fixture.provider.beforeEmbedBatch = async () => {
      fixture.provider.beforeEmbedBatch = null;
      activity.listener?.(true);
    };
    await publishSessionTranscriptUpdateByIdentity({ agentId: "main", ...session });
    await vi.advanceTimersByTimeAsync(30_000);
    await (manager as unknown as { awaitManagerIdle(): Promise<void> }).awaitManagerIdle();
    expect(
      readPublishedSessionIndex(database, "sessions/main/rebuild.jsonl", "stableproof"),
    ).toEqual(before);
    expect(manager.status().dirty).toBe(true);

    activity.listener?.(false);
    await vi.advanceTimersByTimeAsync(30_000);
    await (manager as unknown as { awaitManagerIdle(): Promise<void> }).awaitManagerIdle();
    expect(
      readPublishedSessionIndex(database, "sessions/main/rebuild.jsonl", "newproof").search,
    ).not.toEqual([]);
    expect(manager.status().dirty).toBe(false);
  });

  it("matches a full reindex for ten turns and skips queued work after opt-out", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const sessionId = "growing-session";
    const sessionKey = `agent:main:chat:${sessionId}`;
    const sessionPath = `sessions/main/${sessionId}.jsonl`;
    const turn = (index: number) => ({
      role: "user" as const,
      timestamp: Date.now(),
      content: `turnmarker${index} ` + `topic${index} detail `.repeat(400),
    });
    const cfg = createConfig({ sources: ["sessions"], sessionMemory: true, cacheEnabled: false });
    const manager = await getFreshManager(cfg);
    onTestFinished(() => manager.close());
    const idle = manager as unknown as { awaitManagerIdle(): Promise<void> };
    await idle.awaitManagerIdle();
    await seedSessionTranscript({ sessionId, sessionKey, messages: [1, 2, 3, 4].map(turn) });
    await manager.sync({ reason: "initial", force: true });
    const database = Reflect.get(manager, "db") as DatabaseSync;
    const initial = readPublishedSessionIndex(database, sessionPath, "turnmarker1");
    const before = initial.chunks;
    expect(before.length).toBeGreaterThan(2);

    fixture.provider.embeddedBatchTexts = [];
    for (let index = 5; index < 15; index += 1) {
      await seedSessionTranscript({ sessionId, sessionKey, messages: [turn(index)] });
      await publishSessionTranscriptUpdateByIdentity({ agentId: "main", sessionId, sessionKey });
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(readPublishedSessionIndex(database, sessionPath, "turnmarker14").search).toEqual([]);
    expect(fixture.provider.embeddedBatchTexts).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    await idle.awaitManagerIdle();

    const after = readPublishedSessionIndex(database, sessionPath, "turnmarker14");
    expect(after.search).not.toEqual([]);
    const kept = before.filter((row) => after.chunks.some((next) => next.id === row.id));
    expect(kept.length).toBeGreaterThanOrEqual(before.length - 1);
    expect(after.chunks).toEqual(expect.arrayContaining(kept));
    expect(readPublishedSessionIndex(database, sessionPath, "turnmarker1").search).toEqual(
      initial.search,
    );
    expect(fixture.provider.embeddedBatchTexts.some((text) => /\bturnmarker1\b/.test(text))).toBe(
      false,
    );
    expect(fixture.provider.embeddedBatchTexts.some((text) => text.includes("turnmarker14"))).toBe(
      true,
    );
    expect(manager.status().dirty).toBe(false);
    const search = async () =>
      (await manager.search("turnmarker14", { lexicalOnly: true, sources: ["sessions"] })).map(
        ({ path, startLine, endLine, snippet, source }) => ({
          path,
          startLine,
          endLine,
          snippet,
          source,
        }),
      );
    const incrementalResults = await search();
    expect(incrementalResults.length).toBeGreaterThan(0);
    await manager.sync({ reason: "full-comparison", force: true });
    expect(await search()).toEqual(incrementalResults);

    fixture.provider.embeddedBatchTexts = [];
    await seedSessionTranscript({ sessionId, sessionKey, messages: [turn(15)] });
    await publishSessionTranscriptUpdateByIdentity({ agentId: "main", sessionId, sessionKey });
    setRuntimeConfigSnapshot({ memory: { search: { rememberAcrossConversations: false } } });
    await vi.advanceTimersByTimeAsync(30_000);
    await idle.awaitManagerIdle();
    expect(fixture.provider.embeddedBatchTexts).toEqual([]);
  });
});
