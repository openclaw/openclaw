import { afterEach, expect, it } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { installDatabaseProcessRole } from "../../infra/database-engine/admission-scope.js";
import { SessionManager } from "../../plugin-sdk/agent-sessions.js";
import {
  loadTranscriptEventsSync,
  readTranscriptStatsSync,
} from "../../plugin-sdk/session-store-runtime.js";
import { appendSessionTranscriptMessageByIdentityStrict } from "../../plugin-sdk/session-transcript-runtime.js";
import { importSessionCatalogHistory } from "../../plugins/session-catalog-history-import.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  appendTranscriptMessage,
  deleteSessionEntryLifecycle,
  forkSessionFromParentTranscript,
  loadSessionEntry,
  loadTranscriptEvents,
  persistSessionTranscriptTurn,
  replaceSessionEntry,
} from "./session-accessor.js";
import {
  transcriptScope,
  withTranscriptDatabase,
} from "./session-transcript-fixture.test-support.js";

afterEach(() => clearRuntimeConfigSnapshot());

type Scope = ReturnType<typeof transcriptScope>;

async function startChat(scope: Scope, transcriptStorage: "v1" | "v2") {
  setRuntimeConfigSnapshot({ session: { transcriptStorage } });
  await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: Date.now() });
  await appendTranscriptMessage(scope, { eventId: "first", message: makeUserMessage("first", 1) });
}

const withChats = (run: (chats: { v1: Scope; v2: Scope }) => Promise<void>) =>
  withTranscriptDatabase("old", async ({ scope: v1 }) => {
    const v2 = transcriptScope(v1.env, "shared", v1.storePath);
    await startChat(v1, "v1");
    await startChat(v2, "v2");
    installDatabaseProcessRole("gateway");
    await run({ v1, v2 });
  });

const oldCalls: [string, string, (scope: Scope) => unknown][] = [
  ["SessionManager.open", "SessionManager.openAsync", (scope) => SessionManager.open(scope)],
  [
    "SessionManager.readSessionContext",
    "SessionManager.readSessionContextAsync",
    (scope) => SessionManager.readSessionContext(scope, (messages) => [...messages].length),
  ],
  [
    "SessionManager.appendMessageToTranscript",
    "SessionManager.appendMessageToTranscriptAsync",
    (scope) => SessionManager.appendMessageToTranscript(scope, makeUserMessage("old call", 2)),
  ],
  ["loadTranscriptEventsSync", "loadTranscriptEvents", (scope) => loadTranscriptEventsSync(scope)],
  [
    "readTranscriptStatsSync",
    "readTranscriptStatsAsync",
    (scope) => readTranscriptStatsSync(scope),
  ],
];

it("refuses old synchronous calls on V2 chats in the Gateway and still runs them on V1", () =>
  withChats(async ({ v1, v2 }) => {
    const before = await loadTranscriptEvents(v2);
    for (const [method, replacement, call] of oldCalls) {
      expect(() => call(v2), method).toThrow(
        `${method} cannot access a chat that uses V2 transcript storage. Await ${replacement} instead.`,
      );
      expect(call(v1), method).toBeDefined();
    }
    const manager = await SessionManager.openAsync(v2);
    expect(() => manager.appendMessage(makeUserMessage("old call", 2))).toThrow(
      "Await SessionManager.appendMessageAsync instead.",
    );
    expect(await loadTranscriptEvents(v2)).toEqual(before);
    expect(JSON.stringify(await loadTranscriptEvents(v1))).toContain("old call");

    await manager.appendMessageAsync(makeUserMessage("new call", 3));
    expect(JSON.stringify(await loadTranscriptEvents(v2))).toContain("new call");
  }));

it("refuses to run old transaction callbacks or start a V2 chat on the main thread", () =>
  withChats(async ({ v1, v2 }) => {
    const append = (scope: Scope) =>
      appendSessionTranscriptMessageByIdentityStrict({
        ...scope,
        message: makeUserMessage("old callback", 2),
        beforeFreshMessageCommit: () => {},
      });
    await expect(append(v2)).rejects.toMatchObject({ code: "SHARED_TRANSCRIPT_SYNC_ACCESS" });
    expect(JSON.stringify(await loadTranscriptEvents(v2))).not.toContain("old callback");
    await append(v1);
    expect(JSON.stringify(await loadTranscriptEvents(v1))).toContain("old callback");

    const fresh = transcriptScope(v2.env, "fresh", v2.storePath);
    await replaceSessionEntry(fresh, { sessionId: fresh.sessionId, updatedAt: Date.now() });
    expect(() =>
      SessionManager.appendMessageToTranscript(fresh, makeUserMessage("old call", 2)),
    ).toThrow("V2 transcript storage");
    expect(await loadTranscriptEvents(fresh)).toEqual([]);
  }));

it("keeps built-in imports and guarded turns off the main thread for V2 chats", () =>
  withChats(async ({ v2 }) => {
    setRuntimeConfigSnapshot({ session: { transcriptStorage: "v2", store: v2.storePath } });
    const unlisted = transcriptScope(v2.env, "unlisted", v2.storePath);
    let allowed = true;
    const assertCurrent = () => {
      if (!allowed) {
        throw new Error("Access revoked");
      }
    };
    const importHistory = (id: string) =>
      importSessionCatalogHistory({
        ...v2,
        catalogId: "fixture",
        threadId: "source",
        config: { session: { store: v2.storePath } },
        commitGuard: assertCurrent,
        read: async () => ({
          hostId: "local",
          threadId: "source",
          items: [{ id, type: "userMessage", text: id }],
        }),
      });
    const persistTurn = (text: string) =>
      persistSessionTranscriptTurn(unlisted, {
        messages: [
          {
            message: makeUserMessage("draft", 2),
            workerPreparation: {
              beforeFreshMessageCommit: assertCurrent,
              prepareMessageAfterIdempotencyCheck: () => makeUserMessage(text, 2),
            },
          },
        ],
      });
    await importHistory("imported");
    await persistTurn("prepared");
    const history = async () =>
      JSON.stringify([await loadTranscriptEvents(v2), await loadTranscriptEvents(unlisted)]);
    const saved = await history();
    expect(saved).toContain("imported");
    expect(saved).toContain("prepared");

    allowed = false;
    await expect(importHistory("refused import")).rejects.toThrow("Access revoked");
    await expect(persistTurn("refused turn")).rejects.toThrow("Access revoked");
    expect(await history()).toBe(saved);
  }));

it("refuses an older chat once a fork shares its history", () =>
  withChats(async ({ v1 }) => {
    expect(loadTranscriptEventsSync(v1)).toHaveLength(2);
    const fork = await forkSessionFromParentTranscript({
      agentId: "main",
      parentEntry: { sessionId: v1.sessionId, updatedAt: Date.now() },
      parentSessionKey: v1.sessionKey,
      sessionKey: "agent:main:fork",
      storePath: v1.storePath,
    });
    expect(fork.status).toBe("created");
    expect(() => loadTranscriptEventsSync(v1)).toThrow("V2 transcript storage");
    expect(await loadTranscriptEvents(v1)).toHaveLength(2);
  }));

it("notices when V2 is turned on, or a chat is recreated in another format, while the Gateway runs", () =>
  withTranscriptDatabase("old", async ({ scope: old }) => {
    installDatabaseProcessRole("gateway");
    await startChat(old, "v1");
    expect(loadTranscriptEventsSync(old)).toHaveLength(2);

    const recreated = transcriptScope(old.env, "recreated", old.storePath);
    await startChat(recreated, "v2");
    expect(() => loadTranscriptEventsSync(recreated)).toThrow("V2 transcript storage");
    expect(loadTranscriptEventsSync(old)).toHaveLength(2);

    for (const [format, refused] of [
      ["v1", false],
      ["v2", true],
    ] as const) {
      const { sessionId } = loadSessionEntry(recreated)!;
      await expect(
        deleteSessionEntryLifecycle({
          ...recreated,
          target: { canonicalKey: recreated.sessionKey, storeKeys: [recreated.sessionKey] },
          archiveTranscript: false,
          deleteTranscriptWithoutArchive: true,
          expectedSessionId: sessionId,
        }),
      ).resolves.toMatchObject({ deleted: true });
      await startChat(recreated, format);
      if (refused) {
        expect(() => loadTranscriptEventsSync(recreated)).toThrow("V2 transcript storage");
      } else {
        expect(loadTranscriptEventsSync(recreated)).toHaveLength(2);
      }
    }
  }));
