/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import "./chat-pane.tsx";
import { readChatTranscriptAttachmentSource } from "./chat-history-state.ts";
import { loadChatHistory, reloadChatHistoryWindow } from "./chat-history.ts";
import {
  createTestChatPane,
  nativeHistorySeq,
  mountHistoryReader,
  expectNativeHistoryRange,
} from "./chat-pane-history.test-support.ts";
import { residentPane, residentAt, olderPages } from "./chat-pane-resident.test-support.ts";
import { handleChatScrollTakeover } from "./scroll.ts";
import { readChatSessionSnapshot } from "./session-message-cache.ts";

it("recovers every evicted newer page through its exact opaque edge", async () => {
  const { pane, state, requests } = await residentAt(6);
  expectNativeHistoryRange(state.chatMessages, 81, 400);
  expect(state.chatHistoryPagination.newerCursor).toBe("after-480");
  const before = requests.length;
  expect(await pane.loadNewerMessages()).toBe(true);
  expect(await pane.loadNewerMessages()).toBe(false);
  expectNativeHistoryRange(state.chatMessages, 241, 400);
  expect(state.chatHistoryPagination.hasNewer).toBeUndefined();
  expect(requests.slice(before)).toEqual([
    { cursor: "after-480", messageId: undefined, offset: undefined, limit: 400 },
  ]);
  expect(requests.every((request) => request.offset === undefined)).toBe(true);
});

it.each([2_000, 400])(
  "continues newer at a clamped %i-pixel window without scroll movement",
  async (height) => {
    const { pane, state, requests } = await residentAt(6);
    expect(state.chatHistoryPagination.newerCursor).toBe("after-480");
    const thread = pane.transcript.scrollElement!;
    Object.defineProperty(thread, "scrollHeight", { configurable: true, value: height });
    thread.scrollTop = Math.max(0, height - thread.clientHeight);
    thread.addEventListener("wheel", (event) => pane.handleTranscriptHistoryIntent(event));
    const before = requests.length;
    // At a restored physical bottom (or a short window), native offset cannot move.
    thread.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 }));
    expect(requests.slice(before)).toEqual([
      { cursor: "after-480", messageId: undefined, offset: undefined, limit: 400 },
    ]);
    await vi.waitFor(() => expect(nativeHistorySeq(state.chatMessages.at(-1))).toBe(640));
    expect(state.chatHistoryPagination.hasNewer).toBeUndefined();
    expect(requests.slice(before)).toEqual([
      { cursor: "after-480", messageId: undefined, offset: undefined, limit: 400 },
    ]);
  },
);

it("bounds sparse response segments independently from visible entry count", async () => {
  const { pane, state } = residentPane((messages) => {
    messages.splice(1);
  }, 1_280);
  await loadChatHistory(state, { deferBranches: true });
  await olderPages(pane, 9);
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([
    481, 561, 641, 721, 801, 881, 961, 1041,
  ]);
  expect(state.chatHistoryPagination.segments).toHaveLength(8);
  expect(state.chatHistoryPagination.newerCursor).toBe("after-1120");
  expect(state.chatHistoryPagination.hasNewer).toBe(true);
});

it("reopens a refreshed partial segment before recovering its discarded successor", async () => {
  const { pane, state, requests, append } = await residentAt(4);
  append(40);
  await loadChatHistory(state, { deferBranches: true });
  expect(nativeHistorySeq(state.chatMessages.at(-1))).toBe(680);
  await pane.loadOlderMessages(false);
  expect(nativeHistorySeq(state.chatMessages.at(-1))).toBe(640);
  expect(state.chatHistoryPagination.needsNewerBoundary).toBe(true);
  const before = requests.length;
  expect(await pane.loadNewerMessages()).toBe(true);
  expect(requests.slice(before)).toEqual([
    { messageId: "source-640", cursor: undefined, offset: undefined, limit: 1 },
    { cursor: "after-640", messageId: undefined, offset: undefined, limit: 400 },
  ]);
  expectNativeHistoryRange(state.chatMessages, 321, 360);
});

it("keeps a detached reader on background refresh and restores the durable tail for Latest", async () => {
  const { state, append } = await residentAt(6);
  const held = state.chatMessages;
  append(40);
  await loadChatHistory(state, { deferBranches: true });
  expect(state.chatMessages).toEqual(held);
  state.scrollToBottom();
  await vi.waitFor(() => expect(nativeHistorySeq(state.chatMessages.at(-1))).toBe(680));
  expect(nativeHistorySeq(state.chatMessages[0])).toBe(601);
  expect(state.chatHistoryPagination.hasNewer).toBeUndefined();
});

it.each(["older", "newer"] as const)(
  "records a retryable %s read interrupted by a same-session refresh",
  async (direction) => {
    const { pane, state, requests, holdNextCursor } = await residentAt(6);
    const loadPage = () =>
      direction === "older" ? pane.loadOlderMessages() : pane.loadNewerMessages();
    const cursor =
      direction === "older"
        ? state.chatHistoryPagination.hasMore && state.chatHistoryPagination.olderCursor
        : state.chatHistoryPagination.newerCursor;
    const before = requests.length;
    const release = holdNextCursor();
    const load = loadPage();
    await vi.waitFor(() => expect(requests.length).toBe(before + 1));
    await loadChatHistory(state, { deferBranches: true, supersedeInFlight: true });
    release();
    expect(await load).toBe(false);
    expect(
      direction === "older"
        ? state.chatHistoryPagination.hasMore && state.chatHistoryPagination.olderCursor
        : state.chatHistoryPagination.newerCursor,
    ).toBe(cursor);
    expect(direction === "older" ? pane.history.olderError?.message : state.lastError).toBe(
      "Loading earlier messages was interrupted.",
    );
    const retry = requests.length;
    expect(await loadPage()).toBe(true);
    expect(requests[retry]?.cursor).toBe(cursor);
  },
);

it.each(["success", "failure"])(
  "preserves reader ownership when a held Latest reload settles with %s",
  async (outcome) => {
    const { pane, state, requests, holdNextTail } = await residentAt(6);
    const held = state.chatMessages;
    const pagination = state.chatHistoryPagination;
    const before = requests.length;
    const release = holdNextTail(
      outcome === "failure" ? new Error("held Latest failed") : undefined,
    );
    state.scrollToBottom();
    await vi.waitFor(() => expect(requests.length).toBe(before + 1));
    const settling = loadChatHistory(state, { deferBranches: true });
    state.chatScrollElement = () => pane.transcript.scrollElement;
    pane.transcript.scrollElement!.scrollTop = 500;
    handleChatScrollTakeover(state);
    expect(state.chatReadingHistory).toBe(true);
    state.lastError = "reader-owned error";
    release();
    await settling;
    await Promise.resolve();
    await Promise.resolve();
    expect(state.chatMessages).toBe(held);
    expect(state.chatHistoryPagination).toEqual(pagination);
    expect(state.chatFollowLocked).toBe(true);
    expect(state.chatReadingHistory).toBe(true);
    expect(state.lastError).toBe("reader-owned error");
  },
);

it.each(["session", "agent", "connection"])(
  "does not scroll or publish a Latest error into a successor %s",
  async (successor) => {
    const { pane, state, requests, holdNextTail } = residentPane();
    if (successor === "agent") {
      state.sessionKey = "global";
      state.assistantAgentId = "main";
    }
    await loadChatHistory(state, { deferBranches: true });
    await olderPages(pane, 6);
    const before = requests.length;
    const release = holdNextTail();
    state.scrollToBottom();
    await vi.waitFor(() => expect(requests.length).toBe(before + 1));
    const settling = loadChatHistory(state, { deferBranches: true });
    if (successor === "session") {
      state.sessionKey = "agent:main:other";
    } else if (successor === "agent") {
      state.assistantAgentId = "other";
    } else {
      state.connectionEpoch += 1;
    }
    state.lastError = "successor error";
    state.chatFollowLocked = true;
    state.chatReadingHistory = true;
    release();
    await settling;
    await Promise.resolve();
    expect(state.lastError).toBe("successor error");
    expect(state.chatFollowLocked).toBe(true);
    expect(state.chatReadingHistory).toBe(true);
  },
);

it("keeps observed source-reset authority when a reader cancels Latest", async () => {
  const { pane, state, requests, holdNextTail } = await residentAt(6);
  let before = requests.length;
  const failRecovery = holdNextTail(new Error("recovery failed"));
  const recovery = reloadChatHistoryWindow(state);
  const rejected = expect(recovery).rejects.toThrow();
  await vi.waitFor(() => expect(requests.length).toBe(before + 1));
  failRecovery();
  await rejected;
  before = requests.length;
  const release = holdNextTail();
  state.scrollToBottom();
  await vi.waitFor(() => expect(requests.length).toBe(before + 1));
  const settling = loadChatHistory(state, { deferBranches: true });
  state.chatScrollElement = () => pane.transcript.scrollElement;
  pane.transcript.scrollElement!.scrollTop = 500;
  handleChatScrollTakeover(state);
  release();
  await settling;
  await Promise.resolve();
  await Promise.resolve();
  expectNativeHistoryRange(state.chatMessages, 561, 80);
  expect(state.chatHistoryPagination.hasNewer).toBeUndefined();
  expect(state.chatFollowLocked).toBe(true);
  expect(state.chatReadingHistory).toBe(true);
});

it("keeps attachment coverage partial at the oldest source while newer history is evicted", async () => {
  const { state } = await residentAt(7);
  expect(state.chatHistoryPagination.hasMore).toBe(false);
  expect(state.chatHistoryPagination.hasNewer).toBe(true);
  expect(readChatTranscriptAttachmentSource(state).coverage).toBe("partial");
});

it("preserves an authoritative empty snapshot through resident admission and cache roundtrip", async () => {
  const { state } = createTestChatPane({
    client: {
      request: async () => ({ messages: [], hasMore: false, completeSnapshot: true }),
    } as unknown as GatewayBrowserClient,
  });
  await loadChatHistory(state, { deferBranches: true });
  const cached = readChatSessionSnapshot(state.chatMessagesBySession!, state, {
    sessionKey: state.sessionKey,
  });
  expect(cached?.messages).toEqual([]);
  expect(cached?.pagination).toMatchObject({ hasMore: false, completeSnapshot: true });
});

it.each([
  { start: 1001, end: 1080, complete: false },
  { start: 1, end: 120, complete: true },
])(
  "replaces disjoint or shrinking tail coverage with $start..$end",
  async ({ start, end, complete }) => {
    const { pane, state, replaceTail } = await residentAt();
    await pane.loadOlderMessages(false);
    replaceTail(start, end, complete);
    await loadChatHistory(state, { deferBranches: true });
    expectNativeHistoryRange(state.chatMessages, start, end - start + 1);
    expect(state.chatHistoryPagination.hasMore).toBe(!complete);
    expect(state.chatHistoryPagination.hasNewer).toBeUndefined();
    if (state.chatHistoryPagination.hasMore) {
      expect(state.chatHistoryPagination.olderCursor).toBe(`before-${start}`);
    }
  },
);

it("uses the refreshed segment's own older edge after its retained prefix is evicted", async () => {
  const { pane, state, requests, append } = await residentAt();
  await pane.loadOlderMessages(false);
  await pane.loadOlderMessages(false);
  for (let refresh = 0; refresh < 8; refresh++) {
    append(40);
    await loadChatHistory(state, { deferBranches: true });
  }
  const first = nativeHistorySeq(state.chatMessages[0])!;
  expect(first).toBe(601);
  expect(state.chatHistoryPagination).toMatchObject({
    hasMore: true,
    olderCursor: `before-${first}`,
  });
  expect(await pane.loadOlderMessages(false)).toBe(true);
  expect(requests.at(-1)?.cursor).toBe(`before-${first}`);
  expect(nativeHistorySeq(state.chatMessages[0])).toBe(521);
  expect(new Set(state.chatMessages.map(nativeHistorySeq)).size).toBe(state.chatMessages.length);
});

it("keeps the visible reader's segment contiguous when a growing tail exceeds the budget", async () => {
  const { pane, state, append } = await residentAt(4);
  const held = state.chatMessages[0];
  mountHistoryReader(pane, {
    thread: pane.transcript.scrollElement!,
    bottom: 60,
    markId: true,
  })([held]);
  append(80);
  await loadChatHistory(state, { deferBranches: true });
  expect(state.chatMessages[0]).toBe(held);
  expectNativeHistoryRange(state.chatMessages, 241, 400);
  expect(state.chatHistoryPagination.hasNewer).toBe(true);
  expect(state.chatHistoryPagination.needsNewerBoundary).toBe(true);
});

it("does not advance a rejected held page and retries its exact edge after the reader moves", async () => {
  const { pane, state, requests, holdNextCursor } = await residentAt(4);
  const before = requests.length;
  const release = holdNextCursor();
  const load = pane.loadOlderMessages();
  await vi.waitFor(() => expect(requests.length).toBe(before + 1));
  const [bubble] = mountHistoryReader(pane, {
    thread: pane.transcript.scrollElement!,
    bottom: 60,
  })([state.chatMessages.at(-1)]);
  release();
  expect(await load).toBe(false);
  expectNativeHistoryRange(state.chatMessages, 241, 400);
  expect(state.chatHistoryPagination).toMatchObject({ hasMore: true, olderCursor: "before-241" });
  expect(requests.slice(before).map(({ cursor, limit }) => ({ cursor, limit }))).toEqual([
    { cursor: "before-241", limit: 400 },
    { cursor: "before-241", limit: 80 },
    { cursor: "before-241", limit: 1 },
  ]);
  expect(pane.stagedHistory.page?.limit).toBe(1);
  bubble!.remove();
  expect(await pane.loadOlderMessages(false)).toBe(true);
  expect(requests.length).toBe(before + 3);
  expect(pane.stagedHistory.page).toBeNull();
  expectNativeHistoryRange(state.chatMessages, 240, 321);
  expect(state.chatHistoryPagination).toMatchObject({ olderCursor: "before-240" });
  expect(await pane.loadOlderMessages(false)).toBe(true);
  expect(requests.at(-1)).toMatchObject({ cursor: "before-240", limit: 80 });
});
