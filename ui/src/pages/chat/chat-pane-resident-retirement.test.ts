/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import {
  collectGarbageForTest,
  collectGarbageUntilCollected,
} from "../../test-helpers/garbage-collection.ts";
import "./chat-pane.tsx";
import { loadChatHistory } from "./chat-history.ts";
import { PaneAttachmentCatalog } from "./chat-pane-attachment-catalog.ts";
import { nativeHistorySeq } from "./chat-pane-history.test-support.ts";
import { residentPane, olderPages, isAlive } from "./chat-pane-resident.test-support.ts";
import { createPaneHeaderWorkspaceFixture } from "./chat-pane.test-support.ts";
import { createProps } from "./chat-thread.test-support.ts";
import { buildCachedChatItems } from "./chat-thread.ts";
import type { ChatProps } from "./chat-view.tsx";
import { createTranscriptActions } from "./components/chat-transcript-actions.ts";
import { chainFor, indexFor } from "./components/chat-transcript-message-index.test-support.ts";
import { threadProps } from "./components/chat-transcript.test-support.ts";
import { getChatSessionProjection, reduceChatSessionProjection } from "./history-merge.ts";

it("collects retired concrete bodies and dormant projections while the pane and an error pin stay alive", async () => {
  type BodyReferences = {
    message: WeakRef<object>;
    content: WeakRef<object>;
    media: WeakRef<object>;
  };
  let retired: BodyReferences | undefined;
  let pinned: BodyReferences | undefined;
  const { pane, state } = residentPane((messages) => {
    for (const seq of [601, 602]) {
      const message = messages.find((candidate) => nativeHistorySeq(candidate) === seq);
      if (!message) {
        continue;
      }
      const media = {
        type: "image",
        source: { type: "base64", mediaType: "image/png", data: "c3ludGhldGlj" },
      };
      const content = [
        { type: "text", text: `body-${seq} ${"x".repeat(seq === 601 ? 64 * 1024 : 32)}` },
        media,
      ];
      Object.assign(message, {
        role: "assistant",
        content,
        __openclaw: { id: `source-${seq}`, seq, runId: seq === 601 ? "settled" : "error-pin" },
      });
      const references = {
        message: new WeakRef(message),
        content: new WeakRef(content),
        media: new WeakRef(media),
      };
      if (seq === 601) {
        retired = references;
      } else {
        pinned = references;
      }
    }
    const original = messages.find((candidate) => nativeHistorySeq(candidate) === 601);
    const reply = messages.find((candidate) => nativeHistorySeq(candidate) === 603);
    if (original && reply) {
      Object.assign(reply, {
        __openclaw: {
          id: "source-603",
          seq: 603,
          replyToId: "source-601",
          replyToMessage: { ok: true, message: original },
        },
      });
    }
  });
  pane.paneId = "dormant-physical";
  pane.presentationId = JSON.stringify([pane.paneId, state.sessionKey]);
  expect(pane.presentationId).not.toBe(pane.paneId);
  await loadChatHistory(state, { deferBranches: true });
  const populateDormantOwners = () => {
    for (const [seq, runId, status] of [
      [601, "settled", "completed"],
      [602, "error-pin", "error"],
    ] as const) {
      reduceChatSessionProjection(state, {
        type: "runTerminal",
        runId,
        status,
        message: state.chatMessages.find((message) => nativeHistorySeq(message) === seq),
      });
    }
    expect(pane.readReplyMessage("source-601")).toBeDefined();
    const input = createProps({
      paneId: pane.presentationId,
      sessionKey: state.sessionKey,
      messages: state.chatMessages,
    });
    const items = buildCachedChatItems(input, "visible");
    buildCachedChatItems(input, "unfiltered");
    const index = indexFor(chainFor(items, { sessionKey: input.sessionKey }), new Map(), {
      assistantName: "Assistant",
      ...input,
    });
    pane.transcript.renderSession(state.sessionKey, (transcript) => {
      transcript.syncMessageRows(index.messageRowKeysById, index.transcriptMessageKeys, {
        messages: state.chatMessages,
        search: null,
      });
      expect(transcript.contentElement).toBeNull();
    });
    const actionContext: Parameters<typeof createTranscriptActions>[0] = {};
    const onFocusComposer = vi.fn();
    const actionProps = threadProps(pane.presentationId, state.sessionKey, state.chatMessages, {
      toolMessages: state.chatToolMessages,
      onFocusComposer,
    });
    const actions = createTranscriptActions(actionContext, actionProps).actions;
    const catalog = new PaneAttachmentCatalog();
    const dispose = catalog.dispose.bind(catalog);
    const unregister = pane.registerAttachmentCatalogRetirement(dispose);
    onTestFinished(unregister);
    onTestFinished(dispose);
    const chatProps = {
      paneId: pane.presentationId,
      sessionKey: state.sessionKey,
      connectionEpoch: state.connectionEpoch,
    } as ChatProps;
    const catalogInput = {
      state,
      selectedSession: undefined,
      currentAgentId: "main",
      chatProps,
      paneChatProps: chatProps,
      gateway: pane.context.gateway,
      presentation: "desktop" as const,
      workspacePresented: true,
      sessionWorkspace: createPaneHeaderWorkspaceFixture(state),
    };
    expect(catalog.read(catalogInput)?.entries.length).toBeGreaterThan(0);
    catalog.read({ ...catalogInput, workspacePresented: false });
    return {
      control: new WeakRef({ unowned: true }),
      projection: new WeakRef(state.chatMessages),
      actionContext,
      actions,
      onFocusComposer,
    };
  };
  const { control, projection, actionContext, actions, onFocusComposer } = populateDormantOwners();
  await collectGarbageForTest();
  expect(isAlive(control)).toBe(false);
  expect(isAlive(retired!.content)).toBe(true);
  expect(isAlive(pinned!.media)).toBe(true);
  expect(isAlive(projection)).toBe(true);

  await olderPages(pane, 6);
  const run = getChatSessionProjection(state).runs["settled"]!;
  expect(run.message).toBeUndefined();
  expect(JSON.stringify(run).length).toBeLessThan(1_000);
  expect(
    await collectGarbageUntilCollected([
      projection,
      retired!.message,
      retired!.content,
      retired!.media,
    ]),
  ).toBe(true);
  expect(isAlive(projection)).toBe(false);
  expect(isAlive(retired!.message)).toBe(false);
  expect(isAlive(retired!.content)).toBe(false);
  expect(isAlive(retired!.media)).toBe(false);
  expect(isAlive(pinned!.message)).toBe(true);
  expect(isAlive(pinned!.content)).toBe(true);
  expect(isAlive(pinned!.media)).toBe(true);
  expect(state.currentSessionId).toBe("resident-session");
  expect(state.chatHistoryPagination.hasNewer).toBe(true);
  expect(pane.state).toBe(state);
  expect(actionContext.actions?.onFocusComposer).toBe(onFocusComposer);
  actions.onFocusComposer?.();
  expect(onFocusComposer).toHaveBeenCalledOnce();
});
