/* @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import {
  createNativeShowEarlierPane,
  nativeHistoryMessage,
} from "./chat-pane-history.test-support.ts";
import { untimedMessage } from "./chat-thread-fixtures.test-support.ts";
import { reduceChatSessionProjection } from "./history-merge.ts";
import { readChatSessionSnapshot } from "./session-message-cache.ts";
import * as tasks from "./yield-chat-task.ts";

describe("chat pane history submission reconciliation", () => {
  it("replaces a retained follow-up when its canonical user arrives in older history", async () => {
    const canonical = untimedMessage("user", "land PR", {
      id: "land-input",
      seq: 1,
      idempotencyKey: "land-submission:user",
      runId: "land-execution",
      senderName: "Author",
    });
    const peer = {
      ...canonical,
      __openclaw: {
        ...canonical["__openclaw"],
        id: "peer-input",
        seq: 2,
        idempotencyKey: "peer-submission:user",
      },
    };
    const { pane, state } = createNativeShowEarlierPane(
      vi.fn(async () => ({
        messages: [canonical, peer],
        hasMore: false,
        sessionId: "session-id",
        totalMessages: 4,
      })),
    );
    state.currentSessionId = "session-id";
    state.chatMessagesBySession = new Map();
    const tail = [...state.chatMessages];
    for (const runId of ["land-submission", "unrelated-submission"]) {
      reduceChatSessionProjection(state, {
        type: "sendPending",
        runId,
        message: untimedMessage("user", "land PR", {
          idempotencyKey: `${runId}:user`,
          senderName: "Author",
        }),
      });
    }
    const unrelated = state.chatMessages.at(-1);
    const live = { role: "assistant", content: "Still working", __openclaw: { runId: "live-run" } };
    reduceChatSessionProjection(state, { type: "messagePersisted", message: live });

    await pane.loadOlderMessages();

    expect(state.chatMessages).toEqual([canonical, peer, ...tail, unrelated, live]);
    expect(
      readChatSessionSnapshot(state.chatMessagesBySession, state, { sessionKey: state.sessionKey })
        ?.messages,
    ).toEqual(state.chatMessages);
    reduceChatSessionProjection(state, { type: "sendFailed", runId: "unrelated-submission" });
    expect(state.chatMessages).toEqual([canonical, peer, ...tail, live]);
  });
});

it.each(["incoming", "switch", "cursor"])(
  "rechecks the active transcript after yielding an older page: %s",
  async (event) => {
    const messages = Array.from({ length: 70 }, (_, i) => nativeHistoryMessage(i + 931));
    const { pane, state } = createNativeShowEarlierPane(
      vi.fn(async () => ({
        messages,
        hasMore: false,
        sessionId: "session-id",
        totalMessages: 1002,
      })),
      1001,
    );
    state.currentSessionId = "session-id";
    state.chatMessagesBySession = new Map();
    const tail = [...state.chatMessages];
    const live = nativeHistoryMessage(1003);
    using pause = vi.spyOn(tasks, "yieldChatTask").mockImplementationOnce(async () => {
      if (event === "switch") {
        state.sessionKey = "agent:main:another";
      } else if (event === "cursor") {
        state.chatHistoryPagination = { hasMore: true, nextOffset: 3, olderCursor: "changed" };
      } else {
        reduceChatSessionProjection(state, { type: "messagePersisted", message: live });
        state.chatHistoryPagination = { ...state.chatHistoryPagination, totalMessages: 1003 };
      }
    });
    await pane.loadOlderMessages(true);
    expect(pause).toHaveBeenCalledOnce();
    expect(state.chatMessages).toEqual(event !== "incoming" ? tail : [...messages, ...tail, live]);
    if (event === "incoming") {
      expect(state.chatHistoryPagination.totalMessages).toBe(1003);
      expect(
        readChatSessionSnapshot(state.chatMessagesBySession, state, {
          sessionKey: state.sessionKey,
        })?.pagination.totalMessages,
      ).toBe(1003);
    }
  },
);
