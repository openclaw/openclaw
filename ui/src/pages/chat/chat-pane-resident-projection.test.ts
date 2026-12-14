/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  collectGarbageForTest,
  collectGarbageUntilCollected,
} from "../../test-helpers/garbage-collection.ts";
import "./chat-pane.tsx";
import { loadChatHistory } from "./chat-history.ts";
import { admitChatHistoryPages } from "./chat-pane-history-packets.runtime.ts";
import {
  nativeHistorySeq,
  expectNativeHistoryRange,
  createRefreshChatPane,
} from "./chat-pane-history.test-support.ts";
import {
  residentPane,
  residentAt,
  olderPages,
  isAlive,
} from "./chat-pane-resident.test-support.ts";
import * as transcriptResidency from "./chat-pane-transcript-residency.ts";
import * as duplicatePreparation from "./chat-thread-duplicates.ts";
import { createProps } from "./chat-thread.test-support.ts";
import { buildCachedChatItems } from "./chat-thread.ts";
import { reduceChatSessionProjection } from "./history-merge.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";

it.each(["older", "newer"] as const)(
  "retains exact survivor sources while retiring the %s replacement boundary",
  (direction) => {
    const { pane, state } = createRefreshChatPane();
    onTestFinished(() => pane.chatProps?.transcript.dispose());
    const messages = Array.from({ length: 14 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: `reply-fact body ${index + 1}`,
      timestamp: (index + 1) * 10,
      __openclaw: { id: `reply-fact-${index + 1}`, seq: index + 1, runId: `turn-${index >> 1}` },
    }));
    const initial = direction === "older" ? messages.slice(4) : messages.slice(0, 10);
    const incoming = direction === "older" ? messages.slice(0, 10) : messages.slice(4);
    const survivors = messages.slice(4, 10);
    const retained = new Set<unknown>(survivors);
    expect(admitChatHistoryPages(state, [{ messages: initial }], "around")).toBe("messages");
    pane.render();
    const before = expectDefined(pane.chatProps, "initial pane props");
    const retirement = vi.spyOn(transcriptResidency, "retireChatTranscriptSources");
    onTestFinished(() => retirement.mockRestore());

    expect(admitChatHistoryPages(state, [{ messages: incoming }], "around")).toBe("messages");
    expect(state.chatMessages).toEqual(incoming);
    expect(survivors.every((message) => state.chatMessages.includes(message))).toBe(true);
    pane.render();
    const after = expectDefined(pane.chatProps, "replacement pane props");
    expect(after.paneId).toBe(before.paneId);
    expect(after.transcript).toBe(before.transcript);
    expect(retirement).toHaveBeenCalledExactlyOnceWith(
      before.paneId,
      before.transcript,
      state,
      initial.filter((message) => !retained.has(message)),
    );
  },
);

it("accepts off-window persistence before retiring its exact stream and run owners", async () => {
  const { state } = await residentAt();
  const held = state.chatMessages;
  state.chatRunId = "finishing";
  state.chatStream = "later reply";
  state.knownAgentRunIds.add("finishing");
  state.knownAgentRunIds.add("other-run");
  state.chatStreamSegments = [
    { text: "commentary", ts: 1, runId: "finishing", itemId: "commentary" },
    { text: "other segment", ts: 2, runId: "finishing", itemId: "other-item" },
    { text: "peer run", ts: 3, runId: "other-run", itemId: "commentary" },
  ];
  const commentary = {
    role: "assistant",
    content: "persisted commentary",
    __openclaw: { id: "source-80", seq: 80, runId: "finishing" },
    openclawStreamFallback: { itemId: "commentary", runId: "finishing" },
  };
  applySessionMessagePayload(state, { message: commentary, runId: "finishing" }, true, {
    kind: "live",
    activeRunId: "finishing",
  });
  expect(state.chatMessages).toEqual(held);
  expect(state.chatStream).toBe("later reply");
  expect(state.chatStreamSegments.map((segment) => [segment.runId, segment.itemId])).toEqual([
    ["finishing", "other-item"],
    ["other-run", "commentary"],
  ]);
  applySessionMessagePayload(
    state,
    {
      message: {
        role: "assistant",
        content: "durable final",
        __openclaw: { id: "source-81", seq: 81, runId: "finishing" },
      },
      runId: "finishing",
    },
    false,
    { kind: "live", activeRunId: "finishing" },
  );
  expect(state.chatMessages).toEqual(held);
  expect(state.chatStream).toBeNull();
  expect(state.chatStreamSegments.map((segment) => segment.runId)).toEqual(["other-run"]);
  expect([...state.knownAgentRunIds]).toEqual(["other-run"]);
});

it("rebuilds visible and unfiltered search views without resurrecting retired sources", async () => {
  const { pane, state } = await residentAt();
  const props = () =>
    createProps({
      paneId: pane.paneId,
      sessionKey: state.sessionKey,
      messages: state.chatMessages,
      searchOpen: true,
      searchQuery: "body-601",
    });
  expect(JSON.stringify(buildCachedChatItems(props(), "visible"))).toContain("body-601");
  expect(JSON.stringify(buildCachedChatItems(props(), "unfiltered"))).toContain("body-601");
  await olderPages(pane, 6);
  for (const projection of ["visible", "unfiltered"] as const) {
    for (const searchOpen of [true, false, true]) {
      const input = { ...props(), searchOpen };
      const items = JSON.stringify(buildCachedChatItems(input, projection));
      expect(items).not.toContain("body-601");
      if (!searchOpen) {
        expect(items).toContain("body-81");
      }
      expect(input.searchQuery?.query).toBe("body-601");
    }
  }
});

it("reuses complete survivor turns across real older and newer residency cuts", async () => {
  const { pane, state, requests } = residentPane((messages) => {
    for (const message of messages) {
      message.role = nativeHistorySeq(message)! % 2 ? "user" : "assistant";
      message.timestamp = nativeHistorySeq(message)! * 10;
    }
  });
  pane.paneId = "survivor-physical";
  pane.presentationId = JSON.stringify([pane.paneId, state.sessionKey]);
  expect(pane.presentationId).not.toBe(pane.paneId);
  await loadChatHistory(state, { deferBranches: true });
  await olderPages(pane, 4);
  expectNativeHistoryRange(state.chatMessages, 241, 400);
  const survivors = state.chatMessages.slice(0, 320);
  const retained = new Set(survivors);
  const views = ["visible", "unfiltered"] as const;
  const build = (view: (typeof views)[number]) =>
    buildCachedChatItems(
      createProps({
        paneId: pane.presentationId,
        sessionKey: state.sessionKey,
        messages: state.chatMessages,
      }),
      view,
    ).filter((item) => item.kind === "group");
  let previous = views.map(build);
  for (const items of previous) {
    expect(items.flatMap((item) => item.messages.map((entry) => entry.message))).toEqual(
      state.chatMessages,
    );
  }
  const preparation = vi.spyOn(duplicatePreparation, "prepareMessagesForGrouping");
  try {
    for (const direction of ["older", "newer"] as const) {
      preparation.mockClear();
      const before = requests.length;
      expect(
        await (direction === "older" ? pane.loadOlderMessages(false) : pane.loadNewerMessages()),
      ).toBe(true);
      const first = direction === "older" ? 161 : 241;
      expectNativeHistoryRange(state.chatMessages, first, 400);
      const currentSurvivors = state.chatMessages.filter((message) => retained.has(message));
      expect(currentSurvivors).toHaveLength(320);
      expect(currentSurvivors.every((message, index) => message === survivors[index])).toBe(true);
      expect(requests.slice(before)).toEqual([
        {
          cursor: direction === "older" ? "before-241" : "after-560",
          messageId: undefined,
          offset: undefined,
          limit: direction === "older" ? 80 : 400,
        },
      ]);
      expect(state.chatHistoryPagination.hasNewer).toBe(direction === "older" ? true : undefined);
      const next = views.map(build);
      for (const [index, items] of next.entries()) {
        expect(items.flatMap((item) => item.messages.map((entry) => entry.message))).toEqual(
          state.chatMessages,
        );
        const prior = new Map(previous[index]!.map((item) => [item.key, item]));
        const kept = items.filter((item) =>
          item.messages.every((entry) => retained.has(entry.message)),
        );
        expect(kept).toHaveLength(320);
        expect(kept.every((item) => prior.has(item.key))).toBe(true);
        const boundary = kept[0]!;
        const oldBoundary = prior.get(boundary.key)!;
        // The cut changes only source-241's adjacent-reply attribution, not its raw source.
        expect(boundary).not.toBe(oldBoundary);
        expect(boundary).toMatchObject({
          key: oldBoundary.key,
          replyPreviousMessageId: direction === "older" ? "source-240" : undefined,
        });
        expect(boundary.messages[0]!.key).toBe(oldBoundary.messages[0]!.key);
        expect(boundary.messages[0]!.message).toBe(survivors[0]);
        expect(oldBoundary).toMatchObject({
          replyPreviousMessageId: direction === "older" ? undefined : "source-240",
        });
        expect
          .soft(
            kept.slice(1).every((item) => prior.get(item.key) === item),
            direction + ": " + views[index],
          )
          .toBe(true);
      }
      expect
        .soft(
          preparation.mock.calls
            .flatMap(([items]) => items)
            .filter((item) => item.kind === "message" && retained.has(item.message)).length,
          direction + ": retained preparation",
        )
        .toBe(0);
      previous = next;
    }
  } finally {
    preparation.mockRestore();
  }
});

it.each(["plain", "bundle"] as const)(
  "releases a retired %s neighbor while the first turn and bundle owner stays pinned",
  async (kind) => {
    let retired:
      | { message: WeakRef<object>; content: WeakRef<object>; media: WeakRef<object> }
      | undefined;
    let pinned: WeakRef<object> | undefined;
    const { pane, state } = residentPane((messages) => {
      const first = messages.find((message) => nativeHistorySeq(message) === 601);
      const next = messages.find((message) => nativeHistorySeq(message) === 602);
      if (!first || !next) {
        return;
      }
      const media = {
        type: "image",
        source: { type: "base64", mediaType: "image/png", data: "c3ludGhldGlj" },
      };
      const content =
        kind === "bundle"
          ? [
              { type: "tool_result", id: "call", name: "read", text: "result ".repeat(10_000) },
              media,
            ]
          : [{ type: "text", text: "neighbor ".repeat(10_000) }, media];
      Object.assign(first, {
        role: "assistant",
        content:
          kind === "bundle"
            ? [{ type: "tool_call", id: "call", name: "read", arguments: {} }]
            : "first owner",
        __openclaw: { id: "source-601", seq: 601, runId: "error-pin" },
      });
      Object.assign(next, {
        role: kind === "bundle" ? "toolResult" : "assistant",
        content,
        __openclaw: { id: "source-602", seq: 602 },
      });
      pinned = new WeakRef(first);
      retired = {
        message: new WeakRef(next),
        content: new WeakRef(content),
        media: new WeakRef(media),
      };
    });
    await loadChatHistory(state, { deferBranches: true });
    const prime = () => {
      reduceChatSessionProjection(state, {
        type: "runTerminal",
        runId: "error-pin",
        status: "error",
        message: state.chatMessages.find((message) => nativeHistorySeq(message) === 601),
      });
      const props = createProps({
        paneId: pane.paneId,
        sessionKey: state.sessionKey,
        messages: state.chatMessages,
      });
      buildCachedChatItems(props, "visible");
      buildCachedChatItems(props, "unfiltered");
      return new WeakRef({ unowned: true });
    };
    const control = prime();
    await collectGarbageForTest();
    expect(isAlive(control)).toBe(false);
    expect(isAlive(retired!.media)).toBe(true);
    await olderPages(pane, 6);
    expect(
      await collectGarbageUntilCollected([
        retired!.message,
        retired!.content,
        retired!.media,
        control,
      ]),
    ).toBe(true);
    expect(isAlive(retired!.message)).toBe(false);
    expect(isAlive(retired!.content)).toBe(false);
    expect(isAlive(retired!.media)).toBe(false);
    expect(isAlive(pinned!)).toBe(true);
    expect(state.chatMessages.some((message) => nativeHistorySeq(message) === 601)).toBe(true);
    expect(pane.state).toBe(state);
  },
);
