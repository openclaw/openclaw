import { sessionPathForSessionIdentity } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { describe, expect, it } from "vitest";
import { seedMemoryForgetTombstones } from "../test-helpers.js";
import { createManagerIndexFixture } from "./manager-index.test-support.js";
import { selectRetainedChatWindows } from "./manager-session-sync-state.js";

const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./index.js");

describe("memory manager session rollover", () => {
  const fixture = createManagerIndexFixture({
    getMemorySearchManager,
    closeAllMemorySearchManagers,
  });
  const chatKey = "agent:main:telegram:group:-100:topic:7";
  const sessionConfig = () =>
    fixture.createConfig({ provider: "none", sources: ["sessions"], sessionMemory: true });
  const seed = (sessionId: string, content: string, sessionKey = chatKey) =>
    fixture.seedSessionTranscript({
      sessionId,
      sessionKey,
      messages: [{ role: "user", timestamp: Date.now(), content, senderIsOwner: true }],
    });
  const openManager = async () => {
    const manager = await fixture.getFreshManager(sessionConfig(), "cli");
    await manager.sync({ reason: "cli", force: true });
    return manager;
  };
  const hitPaths = async (manager: Awaited<ReturnType<typeof openManager>>, query: string) =>
    (await manager.search(query, { lexicalOnly: true, minScore: 0 })).map((hit) => hit.path);

  it("indexes unlinked earlier windows beside the live window of the same chat", async () => {
    await seed("rollover-first", "The first control word is ZAFFIRO927.");
    await seed("rollover-second", "The second control word is GRANATO314.");
    await seed("rollover-live", "The live control word is AMBRA552.");
    const manager = await openManager();

    expect(manager.status().sourceCounts).toMatchObject([{ source: "sessions", files: 3 }]);
    for (const [query, sessionId] of [
      ["ZAFFIRO927", "rollover-first"],
      ["GRANATO314", "rollover-second"],
      ["AMBRA552", "rollover-live"],
    ] as const) {
      expect(await hitPaths(manager, query)).toEqual([
        sessionPathForSessionIdentity("main", sessionId),
      ]);
    }
  });

  it("keeps an earlier window through a targeted sync and an incremental full sync", async () => {
    await seed("targeted-earlier", "The targeted control word is ZAFFIRO927.");
    await seed("targeted-live", "Hello again after the rollover.");
    const manager = await openManager();
    const earlier = [sessionPathForSessionIdentity("main", "targeted-earlier")];
    await manager.sync({
      reason: "session-delta",
      sessions: [{ agentId: "main", sessionId: "targeted-earlier", sessionKey: chatKey }],
    });
    expect(manager.status().sourceCounts).toMatchObject([{ source: "sessions", files: 2 }]);
    expect(await hitPaths(manager, "ZAFFIRO927")).toEqual(earlier);
    await manager.sync({ reason: "cli", force: true });
    expect(await hitPaths(manager, "ZAFFIRO927")).toEqual(earlier);
  });

  it("leaves earlier cron windows out of the index", async () => {
    const cronKey = "agent:main:cron:nightly-report";
    await seed("cron-earlier", "The scheduled control word is ZAFFIRO927.", cronKey);
    await seed("cron-latest", "Scheduled follow-up output.", cronKey);
    await seed("chat-live", "The live control word is AMBRA552.");
    const manager = await openManager();

    expect(await hitPaths(manager, "ZAFFIRO927")).toEqual([]);
    expect(await hitPaths(manager, "AMBRA552")).toHaveLength(1);
  });

  it("keeps a forgotten earlier window out of the index", async () => {
    await seed("forgotten-earlier", "The forgotten control word is ZAFFIRO927.");
    await seed("forgotten-live", "The live control word is AMBRA552.");
    seedMemoryForgetTombstones({ agentId: "main", sessionIds: ["forgotten-earlier"] });
    const manager = await openManager();

    expect(await hitPaths(manager, "ZAFFIRO927")).toEqual([]);
    expect(await hitPaths(manager, "AMBRA552")).toHaveLength(1);
  });

  it("admits retained windows only for a live chat key", () => {
    const entry = (
      artifactKind: "active-session" | "retained-session" | "archive-artifact",
      sessionId: string,
      sessionKey?: string,
    ) => ({
      agentId: "main",
      artifactKind,
      sessionFile: sessionKey ?? sessionId,
      sessionId,
      ...(sessionKey ? { sessionKey } : {}),
    });
    const kept = selectRetainedChatWindows([
      entry("active-session", "live", chatKey),
      entry("active-session", "cron-live", "agent:main:cron:nightly-report"),
      entry("archive-artifact", "archived", "agent:main:gone"),
      entry("retained-session", "earlier", chatKey),
      entry("retained-session", "deleted-chat", "agent:main:gone"),
      entry("retained-session", "cron-earlier", "agent:main:cron:nightly-report"),
      entry("retained-session", "ownerless"),
    ]);
    expect(kept.map((item) => item.sessionId)).toEqual([
      "live",
      "cron-live",
      "archived",
      "earlier",
    ]);
    expect(new Set(kept.map((item) => item.sessionFile)).size).toBe(kept.length);
  });
});
