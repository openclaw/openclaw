/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { IDBFactory } from "fake-indexeddb";
import { expect, it, onTestFinished, vi } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { rewindChatHistory, switchChatHistoryBranch } from "./chat-history-actions.ts";
import {
  fixture,
  initial,
  useHistoryObservationEnvironment,
} from "./chat-history-observation.test-support.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { createMountedPanes, refreshPane } from "./chat-pane-mounted.test-support.ts";
import { subscribeChatPaneSnapshotInvalidation } from "./chat-pane-startup-subscriptions.ts";
import { nativeHistoryMessage } from "./chat-pane.test-support.ts";
import { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { observeChatCache, resolveChatSnapshotKey } from "./session-message-cache.ts";
import { clearStoredChatSnapshots } from "./session-snapshot-invalidation.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";

useHistoryObservationEnvironment();

it("keeps an authoritative empty startup committed when its cache entry is evicted", async () => {
  vi.useRealTimers();
  vi.stubGlobal("indexedDB", new IDBFactory());
  const h = await fixture(initial, false);
  const state = h.makeState();
  state.sessionKey = "agent:main:empty";
  const store = new SessionSnapshotStore(state.chatMessagesBySession);
  store.connect();
  observeChatCache(state.chatMessagesBySession, store);
  const stop = subscribeChatPaneSnapshotInvalidation(() => state);
  onTestFinished(async () => {
    stop();
    store.disconnect();
    await store.whenIdle();
    await clearStoredChatSnapshots();
  });

  const broadcasts = vi.spyOn(localStorage, "setItem");
  const loading = h.begin(state, true);
  expect(getChatHistoryLoadState(state).phase).toBe("in-flight");
  expectDefined(h.reads[0], "Startup request").pending.resolve({ messages: [] });
  await loading;

  expect(getChatHistoryLoadState(state).phase).toBe("committed");
  expect(state.chatMessages).toEqual([]);
  expect(state.currentSessionId).toBeNull();
  const snapshotKey = resolveChatSnapshotKey(state, { sessionKey: state.sessionKey });
  expect(await store.read(snapshotKey)).toBeNull();
  const eviction = expectDefined(
    broadcasts.mock.calls.findLast(
      ([name]) => name === "openclaw.control.chatSnapshots.invalidate.v1",
    )?.[1],
    "Cache eviction broadcast",
  );
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: "openclaw.control.chatSnapshots.invalidate.v1",
      newValue: eviction,
    }),
  );
  expect(getChatHistoryLoadState(state).phase).toBe("committed");
  await store.delete(snapshotKey);
  expect(getChatHistoryLoadState(state).phase).toBe("idle");
});

it.each([
  { reason: "branch-switch", eventOrder: "before" },
  { reason: "rewind", eventOrder: "after" },
] as const)(
  "follows $reason with exhausted history when its event arrives $eventOrder cache invalidation",
  async ({ reason, eventOrder }) => {
    vi.useRealTimers();
    vi.stubGlobal("indexedDB", new IDBFactory());
    installTranscriptDomMocks();
    onTestFinished(resetTranscriptTestDom);
    const row: GatewaySessionRow = {
      key: "agent:main:branch-history",
      agentId: "main",
      kind: "direct",
      updatedAt: 1,
      sessionId: "old-session",
      activeLeafEntryId: "old-leaf",
    };
    const replacement = {
      ...row,
      sessionId: "new-session",
      activeLeafEntryId: "new-leaf",
      updatedAt: 2,
    };
    const rows = [row];
    const selected = [
      nativeHistoryMessage(1, "selected prompt"),
      nativeHistoryMessage(2, "selected reply"),
    ];
    const readHistory = vi.fn(async (_method: string, raw: unknown) => {
      const params = asOptionalRecord(raw) ?? {};
      if (params.cursor && rows[0] === replacement) {
        return { kind: "reset" };
      }
      if (rows[0] === replacement) {
        return {
          messages: selected,
          hasMore: false,
          totalMessages: 2,
          deltaCursor: "new-cursor",
          sessionInfo: replacement,
        };
      }
      return {
        messages: (params.cursor === "older-page" ? [1, 2, 3, 4] : [5, 6]).map((seq) =>
          nativeHistoryMessage(seq),
        ),
        hasMore: params.cursor !== "older-page",
        ...(params.cursor === "older-page"
          ? {}
          : { nextOffset: 2, olderCursor: "older-page", deltaCursor: "old-cursor" }),
        totalMessages: 6,
        sessionInfo: row,
      };
    });
    const mounted = createMountedPanes(rows, "main", undefined, {
      "chat.history": readHistory,
      "chat.startup": readHistory,
    });
    vi.spyOn(mounted.sessions, "listBranches").mockResolvedValue([]);
    await mounted.sessions.refresh({ agentId: "main", force: true });
    const follower = mounted.mount(row.key);
    const writer = mounted.mount(row.key);
    await Promise.all([follower, writer].map(refreshPane));
    follower.state.chatMessage = "unsent follower draft";
    await follower.loadOlderMessages();
    expect(follower.state.chatMessages).toHaveLength(6);
    expect(follower.state.chatHistoryPagination.hasMore).toBe(false);
    writer.state.chatMessagesBySession = new Map();
    const store = new SessionSnapshotStore(writer.state.chatMessagesBySession);
    store.connect();
    observeChatCache(writer.state.chatMessagesBySession, store);
    onTestFinished(async () => {
      store.disconnect();
      await store.whenIdle();
      await clearStoredChatSnapshots();
    });
    const broadcast = vi.spyOn(localStorage, "setItem");
    const emitChange = async () => {
      // Canonical list admission establishes the replacement physical session.
      await mounted.sessions.refresh({ agentId: "main", force: true });
      mounted.emitGatewayEvent("sessions.changed", {
        sessionKey: row.key,
        sessionId: replacement.sessionId,
        agentId: "main",
        reason,
        session: replacement,
      });
      const load = getChatHistoryLoadState(follower.state);
      if (load.phase === "in-flight") {
        await (load.refresh?.promise ?? load.promise);
      }
    };
    const mutate = async () => {
      rows[0] = replacement;
      if (eventOrder === "before") {
        await emitChange();
      }
      return {};
    };
    vi.spyOn(mounted.sessions, "switchBranch").mockImplementation(mutate);
    vi.spyOn(mounted.sessions, "rewind").mockImplementation(mutate);
    if (reason === "branch-switch") {
      expect(await switchChatHistoryBranch(writer.state, "new-leaf")).toBe(true);
    } else {
      expect(
        await rewindChatHistory(
          writer.state,
          "rewind-entry",
          new ChatAttachmentReadLifecycle(() => {}),
        ),
      ).not.toBeNull();
    }
    const invalidation = expectDefined(
      broadcast.mock.calls.findLast(
        ([name]) => name === "openclaw.control.chatSnapshots.invalidate.v1",
      )?.[1],
      "History invalidation broadcast",
    );
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "openclaw.control.chatSnapshots.invalidate.v1",
        newValue: invalidation,
      }),
    );
    if (eventOrder === "after") {
      await emitChange();
    }
    expect(follower.state.chatMessages).toEqual(selected);
    expect(follower.state.currentSessionId).toBe("new-session");
    expect(follower.state.chatMessage).toBe("unsent follower draft");
    expect(follower.state.chatHistoryPagination.hasMore).toBe(false);
  },
);
