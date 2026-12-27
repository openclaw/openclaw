import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import { setActivePluginRegistry } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { resolveSessionTranscriptsDirForAgent } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { createEmptyPluginRegistry } from "openclaw/plugin-sdk/plugin-test-runtime";
import { deleteSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { expect, it, vi } from "vitest";
import {
  countMemoryIndexFtsMatches,
  createManagerIndexFixture,
} from "./manager-index.test-support.js";

const fixture = createManagerIndexFixture(await import("./index.js"));

const recallConfig = (reader: boolean, vectors = false): OpenClawConfig => {
  const registry = createEmptyPluginRegistry();
  if (reader) {
    registry.memoryTranscriptReaders.push({ pluginId: "reader", reader: { agentIds: "all" } });
  }
  setActivePluginRegistry(registry);
  return fixture.createConfig({
    ...(vectors ? {} : { provider: "none" }),
    rememberAcrossConversations: true,
    vectorEnabled: vectors,
    minScore: 0,
  });
};
const seedChat = (sessionId: string, content: string) =>
  fixture.seedSessionTranscript({
    sessionId,
    messages: [{ role: "user", timestamp: Date.now(), content }],
  });

it("pauses chat indexing without a reader and resumes when one is turned on", async () => {
  await seedChat("before-pause", "The first canary is NEBULA-47.");
  const reading = await fixture.getFreshManager(recallConfig(true));
  await reading.sync({ reason: "test", force: true });
  const chats = { minScore: 0, sources: ["sessions" as const] };
  await expect(reading.search("NEBULA-47", chats)).resolves.toHaveLength(1);
  await reading.close();

  await seedChat("during-pause", "The second canary is QUASAR-52.");
  const paused = await fixture.getFreshManager(recallConfig(false));
  await paused.sync({ reason: "reconcile" });
  expect(paused.status()).toMatchObject({
    sources: ["memory"],
    custom: { indexIdentity: { status: "valid" } },
  });
  expect((await paused.search("alpha", { minScore: 0 }))[0]?.source).toBe("memory");
  await paused.close();

  const resumed = await fixture.getFreshManager(recallConfig(true));
  await expect(resumed.search("NEBULA-47", chats)).resolves.toHaveLength(1);
  expect(resumed.status().custom).toMatchObject({ indexIdentity: { status: "valid" } });
  await resumed.sync({ reason: "cli" });
  await expect(resumed.search("QUASAR-52", chats)).resolves.toHaveLength(1);
});

it("indexes chats on the first request when notes were indexed without them", async () => {
  await seedChat("earlier-chat", "The recall canary is NEBULA-47.");
  const notesOnly = await fixture.getFreshManager(recallConfig(false));
  await notesOnly.sync({ reason: "test", force: true });
  expect(notesOnly.status().sources).toEqual(["memory"]);
  await expect(notesOnly.search("NEBULA-47", { minScore: 0 })).resolves.toEqual([]);

  await expect(
    notesOnly.search("NEBULA-47", { minScore: 0, sources: ["sessions"] }),
  ).resolves.toMatchObject([{ source: "sessions" }]);
  await notesOnly.close();

  const explicit = recallConfig(false);
  explicit.memory!.search!.sources = ["memory", "sessions"];
  const searchable = await fixture.getFreshManager(explicit);
  await expect(searchable.search("NEBULA-47", { minScore: 0 })).resolves.toMatchObject([
    { source: "sessions" },
  ]);
  expect(searchable.status().custom).toMatchObject({ indexIdentity: { status: "valid" } });
});

it("starts chat indexing for a requested search outside the request's context", async () => {
  await seedChat("earlier-chat", "The recall canary is NEBULA-47.");
  const notesOnly = await fixture.getFreshManager(recallConfig(false));
  await notesOnly.sync({ reason: "test", force: true });
  const request = new AsyncLocalStorage<string>();
  const seen: Record<string, string | undefined> = {};
  const sessionOps = notesOnly as unknown as Record<
    "ensureSessionListener" | "ensureSessionStartupCatchup",
    () => unknown
  >;
  for (const name of ["ensureSessionListener", "ensureSessionStartupCatchup"] as const) {
    const original = sessionOps[name].bind(notesOnly);
    vi.spyOn(sessionOps, name).mockImplementation(() => {
      seen[name] ??= request.getStore() ?? "detached";
      return original();
    });
  }

  await request.run("operator read", () =>
    notesOnly.search("NEBULA-47", { minScore: 0, sources: ["sessions"] }),
  );

  await vi.waitFor(() =>
    expect(seen).toEqual({
      ensureSessionListener: "detached",
      ensureSessionStartupCatchup: "detached",
    }),
  );
});

it("removes only deleted chats from an index nothing reads", async () => {
  await seedChat("deleted-while-closed", "The first canary is NEBULA-47.");
  await seedChat("deleted-while-open", "The second canary is QUASAR-52.");
  await seedChat("kept", "The third canary is PULSAR-63.");
  const reading = await fixture.getFreshManager(recallConfig(true, true));
  await reading.sync({ reason: "test", force: true });
  const databasePath = reading.status().dbPath!;
  const indexed = () =>
    ["NEBULA-47", "QUASAR-52", "PULSAR-63", "COMET-74"].filter(
      (canary) => countMemoryIndexFtsMatches(databasePath, canary) > 0,
    );
  expect(indexed()).toEqual(["NEBULA-47", "QUASAR-52", "PULSAR-63"]);
  await reading.close();

  const storePath = path.join(resolveSessionTranscriptsDirForAgent("main"), "sessions.json");
  const deleteChat = (sessionId: string, archiveTranscript: boolean) =>
    deleteSessionEntry({
      agentId: "main",
      sessionKey: `agent:main:memory:${sessionId}`,
      storePath,
      archiveTranscript,
    });
  await seedChat("never-indexed", "The fourth canary is COMET-74.");
  await expect(deleteChat("deleted-while-closed", false)).resolves.toBe(true);
  const paused = await fixture.getFreshManager(recallConfig(false, true));
  await vi.waitFor(() => expect(indexed()).toEqual(["QUASAR-52", "PULSAR-63"]));
  expect(paused.status().vector).toMatchObject({ index: { state: "complete" } });

  await expect(deleteChat("deleted-while-open", true)).resolves.toBe(true);
  await paused.sync({ reason: "cli" });
  expect(indexed()).toEqual(["PULSAR-63"]);
  await paused.close();

  await expect(deleteChat("kept", false)).resolves.toBe(true);
  const optedOut = recallConfig(false, true);
  optedOut.memory!.search!.rememberAcrossConversations = false;
  await fixture.getFreshManager(optedOut);
  await vi.waitFor(() => expect(indexed()).toEqual([]));
});

it("keeps indexing notes when the chats to clean up cannot be listed", async () => {
  await seedChat("old-chat", "The recall canary is NEBULA-47.");
  const reading = await fixture.getFreshManager(recallConfig(true));
  await reading.sync({ reason: "test", force: true });
  await reading.close();

  const paused = await fixture.getFreshManager(recallConfig(false));
  const listing = vi
    .spyOn(
      paused as unknown as { listSessionCorpusEntries: () => Promise<unknown[]> },
      "listSessionCorpusEntries",
    )
    .mockRejectedValue(new Error("chat store unavailable"));
  await fs.writeFile(path.join(fixture.paths.memory, "later.md"), "The later note says COMET-74.");
  await paused.sync({ reason: "cli" });

  expect(listing).toHaveBeenCalled();
  await expect(paused.search("COMET-74", { minScore: 0 })).resolves.toMatchObject([
    { source: "memory" },
  ]);
  expect(countMemoryIndexFtsMatches(paused.status().dbPath!, "NEBULA-47")).toBeGreaterThan(0);
});
