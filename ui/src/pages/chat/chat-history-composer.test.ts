// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { rewindChatHistory } from "./chat-history-actions.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { untimedMessage } from "./chat-thread-fixtures.test-support.ts";
import { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
import {
  loadChatComposerState,
  markChatComposerEdit,
  persistChatComposerState,
} from "./composer-draft-storage.ts";
import { ChatComposerPersistence } from "./composer-persistence.ts";
import { reduceChatSessionProjection } from "./history-merge.ts";
import { handleChatDraftChange } from "./input-history.ts";

beforeEach(() => vi.stubGlobal("sessionStorage", createStorageMock()));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function createRewindHost(
  response: Promise<{ editorText: string }>,
  sessionKey = "agent:main:session-a",
  history: () => ChatHistoryResult | Promise<ChatHistoryResult> = () => ({ messages: [] }),
) {
  const state = Object.assign(
    makeChatHost({
      requestHandlers: { "chat.history": history },
      sessionKey,
    }),
    {
      chatHistoryPagination: { hasMore: false as const },
      handleChatDraftChange: (next: string, mentions?: ChatState["chatMentions"]): void =>
        handleChatDraftChange(state, next, mentions),
    },
  );
  Object.assign(state.sessions, {
    rewind: vi.fn(() => response),
    refreshReplacement: vi.fn(async () => null),
  });
  vi.spyOn(state.sessions, "listBranches").mockResolvedValue([]);
  onTestFinished(() => state.sessions.dispose());
  return state;
}

function createHeldHistory() {
  const history = createDeferred<ChatHistoryResult>();
  const started = createDeferred();
  const state = createRewindHost(Promise.resolve({ editorText: "edit me" }), undefined, () => {
    started.resolve();
    return history.promise;
  });
  return { state, history, started };
}

function rewind(state: ReturnType<typeof createRewindHost>, entryId: string) {
  return rewindChatHistory(state, entryId, new ChatAttachmentReadLifecycle(() => {}));
}

describe("rewind composer ownership", () => {
  it("keeps the committed prefix visible while rewind history reloads, without retaining its removed tail", async () => {
    const { state, history, started } = createHeldHistory();
    const prefix = untimedMessage("assistant", "Earlier reply", { id: "before", seq: 1 });
    const selected = { role: "user", content: "edit me", __openclaw: { id: "selected", seq: 2 } };
    const removed = untimedMessage("assistant", "Old answer", { id: "removed", seq: 3 });
    state.chatMessages = [prefix, selected, removed];
    reduceChatSessionProjection(state, {
      type: "sendPending",
      runId: "pending-send",
      message: untimedMessage("user", "Pending old send", { idempotencyKey: "pending-send" }),
    });
    const pending = rewind(state, "selected");
    await started.promise;
    expect(state.chatMessages).toEqual([prefix]);
    expect(state.chatMessages[0]).toBe(prefix);
    history.resolve({ messages: [prefix] });
    await pending;
    expect(state.chatMessages).toEqual([prefix]);
    expect(state.chatMessage).toBe("edit me");
  });

  it("refills the composer before the rewind history reload resolves", async () => {
    const { state, history, started } = createHeldHistory();
    state.chatMessages = [
      { role: "user", content: "edit me", __openclaw: { id: "selected", seq: 1 } },
    ];
    const pending = rewind(state, "selected");
    await started.promise;
    expect(state.chatMessage).toBe("edit me");
    history.resolve({ messages: [] });
    await expect(pending).resolves.toMatchObject({ editorText: "edit me" });
  });

  it.each(["accepted", "newer draft"] as const)(
    "retires pending attachment reads only for an accepted replacement: %s",
    async (outcome) => {
      const response = createDeferred<{ editorText: string }>();
      const state = createRewindHost(response.promise);
      state.chatMessage = "existing draft";
      state.chatReplyTarget = { messageId: "unrelated", text: "Old selection" };
      state.chatGoalDraftMode = { action: "start" };
      const notifications: string[] = [];
      const reads = new ChatAttachmentReadLifecycle(() => notifications.push(state.chatMessage));
      const originalSignal = reads.readSignal;
      reads.updatePending(originalSignal, 1);
      notifications.length = 0;
      const pending = rewindChatHistory(state, "original-user", reads);
      if (outcome === "newer draft") {
        state.handleChatDraftChange("newer draft");
      }
      response.resolve({ editorText: "restored prompt" });
      await pending;
      expect(originalSignal.aborted).toBe(outcome === "accepted");
      expect(reads.pendingReads).toBe(outcome === "accepted" ? 0 : 1);
      expect(notifications).toEqual(outcome === "accepted" ? ["restored prompt"] : []);
      if (outcome === "accepted") {
        expect(state.chatGoalDraftMode).toBeNull();
        expect(state.chatReplyTarget).toBeNull();
        expect(
          loadChatComposerState(state, state.sessionKey).snapshot?.replyTarget,
        ).toBeUndefined();
        expect(loadChatComposerState(state, state.sessionKey).snapshot?.goalMode).toBeUndefined();
        const replacementSignal = reads.readSignal;
        reads.updatePending(replacementSignal, 1);
        reads.updatePending(originalSignal, -1);
        expect(reads.pendingReads).toBe(1);
        expect(replacementSignal.aborted).toBe(false);
      }
    },
  );

  it("does not cancel replacement-generation reads when an old rewind settles", async () => {
    const response = createDeferred<{ editorText: string }>();
    const state = createRewindHost(response.promise);
    const reads = new ChatAttachmentReadLifecycle(() => {});
    const originalSignal = reads.readSignal;
    reads.updatePending(originalSignal, 1);
    const pending = rewindChatHistory(state, "original-user", reads);

    reads.abortReads();
    const replacementSignal = reads.readSignal;
    reads.updatePending(replacementSignal, 1);
    response.resolve({ editorText: "restored source prompt" });
    await pending;

    expect(state.chatMessage).toBe("restored source prompt");
    expect(originalSignal.aborted).toBe(true);
    expect(replacementSignal.aborted).toBe(false);
    expect(reads.pendingReads).toBe(1);
  });

  it.each(["same", "different"] as const)(
    "respects a pending attachment admitted by a %s-session peer before bytes arrive",
    async (session) => {
      const response = createDeferred<{ editorText: string }>();
      const source = createRewindHost(response.promise);
      const peer = {
        client: source.client,
        settings: source.settings,
        sessionKey: session === "same" ? source.sessionKey : "agent:main:session-b",
        chatMessage: "",
        chatQueue: [],
        selectedChatSessionIncognito: false,
      };
      persistChatComposerState(source, source.sessionKey, {
        draft: "",
        draftRevision: Date.now() + 60_000,
      });
      const reads = new ChatAttachmentReadLifecycle(() => {});
      const signal = reads.readSignal;
      reads.updatePending(signal, 1);
      const pending = rewindChatHistory(source, "original-user", reads);
      markChatComposerEdit(peer);
      response.resolve({ editorText: "restored prompt" });
      await pending;
      expect(source.chatMessage).toBe(session === "same" ? "" : "restored prompt");
      expect(signal.aborted).toBe(session !== "same");
    },
  );

  it.each([
    { session: "same", debounced: false },
    { session: "different", debounced: true },
  ])(
    "respects $session-session peer edits (debounced: $debounced)",
    async ({ session, debounced }) => {
      vi.useFakeTimers();
      const response = createDeferred<{ editorText: string }>();
      const source = createRewindHost(response.promise);
      const peer = {
        client: source.client,
        settings: source.settings,
        sessionKey: session === "same" ? source.sessionKey : "agent:main:session-b",
        chatMessage: "",
        chatQueue: [],
        selectedChatSessionIncognito: false,
      };
      const persistence = new ChatComposerPersistence(() => peer);
      persistence.start();
      try {
        const pending = rewindChatHistory(
          source,
          "original-user",
          new ChatAttachmentReadLifecycle(() => {}),
        );
        peer.chatMessage = "newer peer draft";
        persistence.schedule();
        if (debounced) {
          await vi.advanceTimersByTimeAsync(200);
        }
        response.resolve({ editorText: "original prompt" });
        await pending;
        persistence.persistNow();

        expect(peer.chatMessage).toBe("newer peer draft");
        expect(loadChatComposerState(peer, peer.sessionKey).snapshot?.draft).toBe(
          "newer peer draft",
        );
        expect(source.chatMessage).toBe(session === "same" ? "" : "original prompt");
      } finally {
        persistence.stop();
      }
    },
  );

  it("lets a later same-session pane own the rewind replacement", async () => {
    const older = createDeferred<{ editorText: string }>();
    const newer = createDeferred<{ editorText: string }>();
    const first = createRewindHost(older.promise);
    const second = createRewindHost(newer.promise);
    const firstPending = rewindChatHistory(
      first,
      "earlier-user",
      new ChatAttachmentReadLifecycle(() => {}),
    );
    const secondPending = rewindChatHistory(
      second,
      "later-user",
      new ChatAttachmentReadLifecycle(() => {}),
    );
    older.resolve({ editorText: "superseded rewind" });
    await firstPending;
    const firstDraft = first.chatMessage;
    newer.resolve({ editorText: "selected rewind" });
    await secondPending;

    expect(firstDraft).toBe("");
    expect(second.chatMessage).toBe("selected rewind");
    expect(loadChatComposerState(second, second.sessionKey).snapshot?.draft).toBe(
      "selected rewind",
    );
  });

  it.each([{ edit: "attachments" }, { edit: "reply" }])(
    "preserves newer composer $edit while awaiting history",
    async ({ edit }) => {
      const response = createDeferred<{ editorText: string }>();
      const history = createDeferred<ChatHistoryResult>();
      const requestedHistory = createDeferred();
      const canonical = { role: "assistant", content: "retained prefix" };
      const state = createRewindHost(response.promise, "main", () => {
        requestedHistory.resolve();
        return history.promise;
      });
      state.chatMessage = "@Alex keep this draft";
      state.chatMentions = [{ profileId: "alex", start: 0, end: 5 }];
      const pending = rewind(state, "original-user");
      response.resolve({ editorText: "original prompt" });
      await requestedHistory.promise;
      if (edit === "attachments") {
        state.chatAttachments = [
          { id: "new-image", mimeType: "image/png", dataUrl: "data:image/png;base64,aW1hZ2U=" },
        ];
      } else {
        state.chatReplyTarget = { messageId: "newer", text: "Newer quote" };
      }
      const composer = {
        text: state.chatMessage,
        mentions: state.chatMentions,
        attachments: state.chatAttachments,
        goalMode: state.chatGoalDraftMode,
        replyTarget: state.chatReplyTarget,
      };
      history.resolve({ messages: [canonical] });

      await pending;

      expect(state.chatMessages).toEqual([canonical]);
      expect(state.chatMessage).toBe(composer.text);
      expect(state.chatMentions).toEqual(composer.mentions);
      expect(state.chatAttachments).toBe(composer.attachments);
      expect(state.chatGoalDraftMode).toEqual(composer.goalMode);
      expect(state.chatReplyTarget).toEqual(composer.replyTarget);
      expect(state.request).toHaveBeenCalledOnce();
    },
  );

  it("rewinds once when the same message is confirmed twice before it returns", async () => {
    const pending = createDeferred<{ editorText: string }>();
    const state = createRewindHost(pending.promise);
    const first = rewind(state, "selected");
    const second = rewind(state, "selected");
    pending.resolve({ editorText: "edit me" });
    await Promise.all([first, second]);
    expect(state.sessions.rewind).toHaveBeenCalledOnce();
    expect(state.chatMessage).toBe("edit me");
  });

  it.each([
    { picks: ["later", "earlier", "later"], sent: ["later", "earlier", "later"] },
    { picks: ["earlier", "later", "earlier"], sent: ["earlier", "later", "earlier"] },
    { picks: ["earlier", "later", "later"], sent: ["earlier", "later"] },
  ])("only coalesces consecutive pending selections in $picks", async ({ picks, sent }) => {
    const pending = createDeferred<{ editorText: string }>();
    const state = createRewindHost(pending.promise);
    const changes = picks.map((entry) => rewind(state, entry));
    pending.resolve({ editorText: "edit me" });
    await Promise.all(changes);
    expect(vi.mocked(state.sessions.rewind).mock.calls.map(([, entry]) => entry)).toEqual(sent);
  });

  it("sends A again after B has already been refused", async () => {
    const pending = createDeferred<{ editorText: string }>();
    vi.stubGlobal("requestAnimationFrame", (next: FrameRequestCallback) => next(0));
    const state = createRewindHost(pending.promise);
    vi.mocked(state.sessions.rewind)
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error("Changed history"));
    const first = rewind(state, "a");
    await rewind(state, "b");
    const last = rewind(state, "a");
    pending.resolve({ editorText: "chosen" });
    await Promise.all([first, last]);
    expect(state.sessions.rewind).toHaveBeenCalledTimes(3);
    expect(state.chatMessage).toBe("chosen");
  });

  it("sends A again when another pane has taken the composer", async () => {
    const pending = createDeferred<{ editorText: string }>();
    const state = createRewindHost(pending.promise);
    const peer = createRewindHost(pending.promise);
    const changes = [rewind(state, "a"), rewind(peer, "a"), rewind(state, "a")];
    pending.resolve({ editorText: "chosen" });
    await Promise.all(changes);
    expect(state.sessions.rewind).toHaveBeenCalledTimes(2);
    expect(peer.chatMessage).toBe("");
    expect(state.chatMessage).toBe("chosen");
  });

  it("honors a new confirmation after typing between two choices of A", async () => {
    const pending = createDeferred<{ editorText: string }>();
    const state = createRewindHost(pending.promise);
    const first = rewind(state, "a");
    state.handleChatDraftChange("new draft");
    markChatComposerEdit(state);
    const last = rewind(state, "a");
    pending.resolve({ editorText: "chosen" });
    await Promise.all([first, last]);
    expect(state.sessions.rewind).toHaveBeenCalledTimes(2);
    expect(state.chatMessage).toBe("chosen");
  });

  it("lets another chat rewind the same entry ID while the first is pending", async () => {
    const pending = createDeferred<{ editorText: string }>();
    const state = createRewindHost(pending.promise);
    const first = rewind(state, "selected");
    state.sessionKey = "agent:main:session-b";
    const second = rewind(state, "selected");
    pending.resolve({ editorText: "edit me" });
    await Promise.all([first, second]);
    expect(state.sessions.rewind).toHaveBeenCalledTimes(2);
  });

  it("lets only the latest rewind replace the composer", async () => {
    const older = createDeferred<{ editorText: string }>();
    const newer = createDeferred<{ editorText: string }>();
    const state = createRewindHost(older.promise, "main");
    Object.assign(state.sessions, {
      rewind: vi.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise),
    });
    state.chatMessage = "current draft";
    const first = rewind(state, "earlier-user");
    const second = rewind(state, "later-user");
    older.resolve({ editorText: "superseded rewind" });
    await first;
    expect(state.chatMessage).toBe("current draft");
    newer.resolve({ editorText: "selected rewind" });
    await second;
    expect(state.chatMessage).toBe("selected rewind");
  });
});
