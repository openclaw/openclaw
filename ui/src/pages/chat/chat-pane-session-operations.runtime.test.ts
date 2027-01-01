import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApplicationConfigCapability } from "../../app/config.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import {
  captureChatOutboxAdmission,
  storageTargetForComposer,
} from "../../lib/chat/outbox-store.ts";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { getChatAttachmentDataUrl } from "./attachment-payload-store.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { setChatHistoryLoad } from "./chat-history-state.ts";
import { makeChatHost, makeRequestMock, requestCalls } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { createCapturedChatSession } from "./chat-pane-session-operations.runtime.ts";
import { consumePaneSessionHandoff } from "./chat-pane-shared.ts";
import { retryQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { handleChatDraftChange } from "./input-history.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

const clearChatHistory = vi.hoisted(() => vi.fn());

vi.mock("./chat-history-clear.runtime.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat-history-clear.runtime.ts")>()),
  clearChatHistory,
}));

const boardSessionKey = "agent:main:moving-board";

useChatSendBrowserFixture();

function startNewChat({
  newCommandText,
  newCommandAttachments,
  preservesBoard = true,
  historyLoad,
  outerNewCommand = false,
}: {
  newCommandText?: string;
  newCommandAttachments?: ChatAttachment[];
  preservesBoard?: boolean;
  outerNewCommand?: boolean;
  historyLoad?: "refresh" | "first" | "first-failed";
} = {}) {
  const state = Object.assign(
    makeChatHost({
      sessionKey: boardSessionKey,
      currentSessionId: "board-session",
      chatLoading: historyLoad === "refresh" || historyLoad === "first",
      requestHandlers: {
        "chat.history": () => idleChatHistory(boardSessionKey),
        "chat.send": () => {
          throw new Error("Unexpected dispatch");
        },
      },
    }),
    {
      handleChatDraftChange: vi.fn(),
      composerDraftChanged: vi.fn(),
      handleSendChat: vi.fn<ChatPageHost["handleSendChat"]>(async () => true),
    },
  );
  state.handleChatDraftChange.mockImplementation((next, mentions) =>
    handleChatDraftChange(state, next, mentions),
  );
  const request = {
    sessionKey: boardSessionKey,
    requestAgentId: undefined,
    startup: historyLoad !== "refresh",
  };
  if (historyLoad === "first-failed") {
    setChatHistoryLoad(state as unknown as ChatPageHost, {
      ...request,
      phase: "failed",
      message: "History is unavailable.",
      retryable: true,
      outcome: "error",
    });
  } else if (historyLoad) {
    setChatHistoryLoad(state as unknown as ChatPageHost, {
      ...request,
      phase: "pending-presentation",
    });
  }
  const create = vi.fn(async () => "agent:main:new-chat");
  const onSessionChange = vi.fn(() => true);
  const context = { gateway: createApplicationGateway().gateway } as ApplicationContext;
  const capturedNewChat = vi.fn(
    (capturedText?: string, capturedAttachments?: readonly ChatAttachment[]) =>
      createCapturedChatSession({
        state: state as unknown as ChatPageHost,
        context,
        sessions: { create } as unknown as ApplicationContext["sessions"],
        paneId: "pane",
        isCurrent: () => true,
        onSessionChange,
        previousSessionKey: boardSessionKey,
        expiredIncognito: false,
        preservesBoard,
        createParams: { agentId: "main" },
        newCommandText: capturedText,
        newCommandAttachments: capturedAttachments,
        readCreateAccess: () => ({ allowed: true, requiredScope: "operator.write" }),
        confirmReset: async () => true,
        signal: new AbortController().signal,
      }),
  );
  state.createChatSession = capturedNewChat;
  const run = outerNewCommand
    ? (() => {
        state.handleChatDraftChange(`/new ${newCommandText}`, []);
        state.chatAttachments = newCommandAttachments ?? [];
        state.handleSendChat.mockImplementation((message, options) =>
          handleSendChat(state, message, options),
        );
        return handleSendChat(state);
      })()
    : capturedNewChat(newCommandText, newCommandAttachments);
  return { state, run, onSessionChange, context, capturedNewChat };
}

describe("createCapturedChatSession on a chat with a board", () => {
  beforeEach(() => {
    clearChatHistory.mockReset();
  });

  it("sends the captured /new text and files without changing a newer draft", async () => {
    const newerAttachment = createStagedAttachment("newer-draft-att");
    clearChatHistory.mockImplementationOnce(async (host: ChatPageHost) => {
      host.chatMessage = "Keep this newer draft";
      host.chatAttachments = [newerAttachment];
      return "completed";
    });
    const attachment = createStagedAttachment("board-new-att");
    const { state, run } = startNewChat({
      newCommandText: "Write a checklist for moving house",
      newCommandAttachments: [attachment],
    });
    await expect(run).resolves.toBe(true);
    expect(state.handleSendChat).toHaveBeenCalledExactlyOnceWith(
      "Write a checklist for moving house",
      {
        attachmentsOverride: [
          expect.objectContaining({
            fileName: "brief.pdf",
            dataUrl: "data:application/pdf;base64,JVBERi0xLjQK",
          }),
        ],
        replyTargetOverride: null,
        onOutboxAdmitted: expect.any(Function),
      },
    );
    expect(state.chatMessage).toBe("Keep this newer draft");
    expect(state.chatAttachments).toEqual([newerAttachment]);
  });

  it("reports failure so the /new text is restored when the chat changes during the reset", async () => {
    clearChatHistory.mockImplementationOnce(async (host: { sessionKey: string }) => {
      host.sessionKey = "agent:main:other-chat";
      return "completed";
    });
    const { state, run } = startNewChat({ newCommandText: "Write a checklist for moving house" });

    await expect(run).resolves.toBe(false);
    expect(state.handleChatDraftChange).not.toHaveBeenCalled();
    expect(state.handleSendChat).not.toHaveBeenCalled();
  });

  it.each([
    { mode: "uncertain", newer: false, file: true },
    { mode: "uncertain", newer: true, file: true },
    { mode: "refusal", newer: false, file: true },
    { mode: "refusal", newer: true, file: true },
    { mode: "btw", newer: false, file: false },
    { mode: "btw", newer: true, file: false },
    { mode: "btw", newer: false, file: true },
    { mode: "btw", newer: true, file: true },
  ] as const)(
    "retains the original after $mode (newer input: $newer, original file: $file)",
    async ({ mode, newer, file }) => {
      const suffix =
        mode === "btw" ? "/btw Explain the original question" : "Keep the original checklist";
      const newerDraft = "Keep this newer draft for a later message";
      const newerPaste = "Later pasted notes must stay separate.\n".repeat(40);
      const original = file ? createStagedAttachment("original-recovery-file") : undefined;
      const originalDataUrl = original ? getChatAttachmentDataUrl(original) : undefined;
      const paste: ChatAttachment = {
        id: "newer-recovery-paste",
        fileName: "pasted-text-later.txt",
        mimeType: "text/plain",
        origin: "paste",
        dataUrl: `data:text/plain;base64,${Buffer.from(newerPaste).toString("base64")}`,
      };
      let disabledUploads: ReturnType<typeof createApplicationConfigCapability> | undefined;
      if (mode === "refusal") {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => Response.json({ uploadsEnabled: false })),
        );
        disabledUploads = createApplicationConfigCapability({ resourceBasePath: "" });
        await disabledUploads.refresh();
      }
      clearChatHistory.mockImplementationOnce(async (host: ChatPageHost) => {
        if (newer) {
          host.handleChatDraftChange(newerDraft, []);
          host.chatAttachments = [paste];
        }
        if (disabledUploads) {
          host.uploadConfig = disabledUploads;
        }
        return mode === "uncertain" ? "uncertain" : "completed";
      });
      const { state, run } = startNewChat({
        newCommandText: suffix,
        newCommandAttachments: original ? [original] : [],
      });
      state.handleSendChat.mockImplementation((message, options) =>
        handleSendChat(state, message, options),
      );
      const opening = vi.fn(async (_question: string, _attachments?: ChatAttachment[]) => false);
      state.openSessionCompanion = opening;

      await expect(run).resolves.toBe(true);

      expect(state.chatMessage).toBe(newer ? newerDraft : suffix);
      if (newer) {
        expect(state.chatAttachments).toEqual([paste]);
      }
      const recovered = newer
        ? state.chatQueue[0]
        : { text: state.chatMessage, attachments: state.chatAttachments };
      expect(recovered?.text).toBe(suffix);
      expect(recovered?.attachments?.map(getChatAttachmentDataUrl) ?? []).toEqual(
        original ? [originalDataUrl] : [],
      );
      expect(state.chatQueue).toHaveLength(newer ? 1 : 0);
      const saved = listStoredChatOutboxes(state).flatMap((outbox) => outbox.queue);
      expect(saved).toHaveLength(newer ? 1 : 0);
      if (newer) {
        expect(saved[0]).toMatchObject({ text: suffix, sendState: "failed" });
        expect(saved[0]?.attachments?.map(getChatAttachmentDataUrl) ?? []).toEqual(
          original ? [originalDataUrl] : [],
        );
      }
      expect(state.chatComposerFallbackByScope).toEqual({});
      expect(requestCalls(state.request, "chat.send")).toHaveLength(0);
      expect(opening).toHaveBeenCalledTimes(mode === "btw" ? 1 : 0);
      expect(state.handleSendChat).toHaveBeenCalledTimes(mode === "uncertain" ? 0 : 1);

      if (mode === "btw" && newer) {
        const queued = state.chatQueue[0]!;
        expect(queued).toMatchObject({
          localCommandName: "btw",
          localCommandArgs: "Explain the original question",
        });
        opening.mockResolvedValueOnce(true);

        await retryQueuedChatMessage(state, queued.id, { source: "user" });

        expect(opening).toHaveBeenCalledTimes(2);
        expect(opening.mock.calls[1]?.[0]).toBe("Explain the original question");
        expect(opening.mock.calls[1]?.[1]?.map(getChatAttachmentDataUrl) ?? []).toEqual(
          original ? [originalDataUrl] : [],
        );
        expect(state.chatQueue).toHaveLength(0);
        expect(listStoredChatOutboxes(state).flatMap((outbox) => outbox.queue)).toHaveLength(0);
        expect(state.chatMessage).toBe(newerDraft);
        expect(state.chatAttachments).toEqual([paste]);
        expect(requestCalls(state.request, "chat.send")).toHaveLength(0);
      }
    },
  );

  it("recovers the original when an unrelated newer row is already retained", async () => {
    const caseId = "unrelated-retained-row";
    const suffix = "Recover the original captured checklist";
    const newerDraft = "Keep this newer composer draft";
    const original = createStagedAttachment("original-with-retained-newer-row");
    const originalDataUrl = getChatAttachmentDataUrl(original);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ uploadsEnabled: false })),
    );
    const uploads = createApplicationConfigCapability({ resourceBasePath: "" });
    await uploads.refresh();
    clearChatHistory.mockImplementationOnce(async (host: ChatPageHost) => {
      host.handleChatDraftChange(newerDraft, []);
      host.uploadConfig = uploads;
      const admission = captureChatOutboxAdmission(host, boardSessionKey);
      const owner = chatOutboxOwner(host);
      const unrelated = owner.stage(host, admission.scope, {
        id: "unrelated-newer-row",
        text: "An unrelated newer retained message",
        createdAt: 1,
        sendState: "failed",
        ...admission.scope,
      });
      expect(owner.admit(host, admission, unrelated)).toBe("admitted");
      return "completed";
    });
    const { state, run } = startNewChat({
      newCommandText: suffix,
      newCommandAttachments: [original],
    });
    const receipts = vi.fn();
    state.handleSendChat.mockImplementation((message, options) =>
      handleSendChat(state, message, {
        ...options,
        onOutboxAdmitted: (receipt) => {
          receipts(receipt);
          options?.onOutboxAdmitted?.(receipt);
        },
      }),
    );
    await expect(run).resolves.toBe(true);
    const saved = listStoredChatOutboxes(state).flatMap((outbox) => outbox.queue);
    const inputs = [
      { text: state.chatMessage, attachments: state.chatAttachments },
      ...state.chatQueue,
      ...saved,
      ...Object.values(state.chatComposerFallbackByScope).map((draft) => ({
        text: draft.message,
        attachments: draft.attachments,
      })),
    ];
    const observation = {
      caseId,
      composer: state.chatMessage,
      originalTextRetained: inputs.some((input) => input.text === suffix),
      originalFileRetained: inputs.some((input) =>
        input.attachments?.some((file) => getChatAttachmentDataUrl(file) === originalDataUrl),
      ),
      queued: state.chatQueue.map(({ id, text, sendState }) => ({ id, text, sendState })),
      saved: saved.map(({ id, text, sendState }) => ({ id, text, sendState })),
      receiptCount: receipts.mock.calls.length,
      sendCount: requestCalls(state.request, "chat.send").length,
    };
    expect(observation.originalTextRetained).toBe(true);
    expect(observation.originalFileRetained).toBe(true);
    expect(saved.filter((item) => item.id === "unrelated-newer-row")).toMatchObject([
      { text: "An unrelated newer retained message", sendState: "failed" },
    ]);
    expect(receipts).not.toHaveBeenCalled();
    expect(observation.sendCount).toBe(0);
  });

  it("recovers recorded audio after outer /new reaches the /btw refusal", async () => {
    const caseId = "outer-new-recorded-audio";
    const suffix = "/btw What is making this sound?";
    const clip: ChatAttachment = {
      id: "recorded-reset-clip",
      fileName: "clip.wav",
      mimeType: "audio/wav",
      origin: "file",
      recordedAudio: true,
      dataUrl: "data:audio/wav;base64,UklGRg==",
    };
    clearChatHistory.mockResolvedValueOnce("completed");
    const { state, run, capturedNewChat } = startNewChat({
      newCommandText: suffix,
      newCommandAttachments: [clip],
      outerNewCommand: true,
    });
    const opening = vi.fn();
    state.openSessionCompanion = opening;
    const receipts = vi.fn();
    state.handleSendChat.mockImplementation((message, options) =>
      handleSendChat(state, message, {
        ...options,
        onOutboxAdmitted: (receipt) => {
          receipts(receipt);
          options?.onOutboxAdmitted?.(receipt);
        },
      }),
    );
    await run;
    const saved = listStoredChatOutboxes(state).flatMap((outbox) => outbox.queue);
    const inputs = [
      { text: state.chatMessage, attachments: state.chatAttachments },
      ...state.chatQueue,
      ...saved,
      ...Object.values(state.chatComposerFallbackByScope).map((draft) => ({
        text: draft.message,
        attachments: draft.attachments,
      })),
    ];
    const observation = {
      caseId,
      composer: state.chatMessage,
      originalTextRetained: inputs.some((input) => input.text === suffix),
      originalFileRetained: inputs.some((input) =>
        input.attachments?.some(
          (file) => file.recordedAudio && getChatAttachmentDataUrl(file) === clip.dataUrl,
        ),
      ),
      outerCalls: capturedNewChat.mock.calls.length,
      resetCalls: clearChatHistory.mock.calls.length,
      capturedAudio: capturedNewChat.mock.calls[0]?.[1]?.some(
        (file) => file.recordedAudio && getChatAttachmentDataUrl(file) === clip.dataUrl,
      ),
      openingCount: opening.mock.calls.length,
      receiptCount: receipts.mock.calls.length,
      sendCount: requestCalls(state.request, "chat.send").length,
    };
    expect(observation.outerCalls).toBe(1);
    expect(observation.resetCalls).toBe(1);
    expect(observation.capturedAudio).toBe(true);
    expect(capturedNewChat.mock.calls[0]?.[0]).toBe(suffix);
    expect(observation.originalTextRetained).toBe(true);
    expect(observation.originalFileRetained).toBe(true);
    expect(opening).not.toHaveBeenCalled();
    expect(receipts).not.toHaveBeenCalled();
    expect(observation.sendCount).toBe(0);
    expect(state.lastError).toMatch(/main chat/i);
  });

  it("retains captured export rejection input without replacing newer input", async () => {
    const suffix = "/export-session notes.md";
    const original = createStagedAttachment("export-original-file");
    const dataUrl = getChatAttachmentDataUrl(original);
    clearChatHistory.mockImplementationOnce(async (host: ChatPageHost) => {
      host.handleChatDraftChange("Keep the newer export draft", []);
      return "completed";
    });
    const { state, run, capturedNewChat } = startNewChat({
      newCommandText: suffix,
      newCommandAttachments: [original],
      outerNewCommand: true,
    });
    await run;
    const inputs = [
      { text: state.chatMessage, attachments: state.chatAttachments },
      ...state.chatQueue,
      ...listStoredChatOutboxes(state).flatMap((outbox) => outbox.queue),
      ...Object.values(state.chatComposerFallbackByScope).map((draft) => ({
        text: draft.message,
        attachments: draft.attachments,
      })),
    ];
    expect(capturedNewChat).toHaveBeenCalledOnce();
    expect(clearChatHistory).toHaveBeenCalledOnce();
    expect(inputs.some((input) => input.text === suffix)).toBe(true);
    expect(
      inputs.some((input) =>
        input.attachments?.some((file) => getChatAttachmentDataUrl(file) === dataUrl),
      ),
    ).toBe(true);
    expect(requestCalls(state.request, "chat.send")).toHaveLength(0);
  });

  it("retries captured clear through UI confirmation on its original route", async () => {
    const clearRuntime = await vi.importActual<typeof import("./chat-history-clear.runtime.ts")>(
      "./chat-history-clear.runtime.ts",
    );
    clearChatHistory.mockImplementation(clearRuntime.clearChatHistory);
    clearChatHistory.mockImplementationOnce(async (host: ChatPageHost) => {
      host.handleChatDraftChange("Keep the newer clear draft", []);
      return "uncertain";
    });
    const { state, run } = startNewChat({ newCommandText: "/clear", outerNewCommand: true });
    state.request.mockImplementation(
      makeRequestMock({
        "chat.history": () => idleChatHistory(boardSessionKey),
        "sessions.reset": {},
        "chat.send": { status: "ok", runId: "unexpected-clear-send", messageSeq: 1 },
      }),
    );
    const confirm = vi.fn(async () => true);
    state.confirmConversationReset = confirm;
    await run;
    const retained =
      state.chatMessage === "/clear" || state.chatQueue.some((item) => item.text === "/clear");
    const queued = state.chatQueue.find((item) => item.text === "/clear");
    let hiddenResetCount = 0;
    let hiddenSendCount = 0;
    if (queued) {
      const peer = makeChatHost({
        client: state.client,
        sessionKey: "agent:main:other-clear-route",
        confirmConversationReset: confirm,
      });
      const release = chatOutboxOwner(state).subscribe(peer);
      try {
        await retryQueuedChatMessage(peer, queued.id, { source: "user" });
      } finally {
        release();
      }
      hiddenResetCount = requestCalls(state.request, "sessions.reset").length;
      hiddenSendCount = requestCalls(state.request, "chat.send").length;
      await retryQueuedChatMessage(state, queued.id, { source: "user" });
    } else {
      await handleSendChat(state);
    }
    expect(retained).toBe(true);
    expect(hiddenResetCount).toBe(0);
    expect(hiddenSendCount).toBe(0);
    expect(clearChatHistory).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledOnce();
    const resets = requestCalls(state.request, "sessions.reset");
    expect(resets).toHaveLength(1);
    expect(resets.map(([, params]) => params)).toMatchObject([{ key: boardSessionKey }]);
    expect(requestCalls(state.request, "chat.send")).toHaveLength(0);
  });

  it.each(["session", "connection"] as const)(
    "does not recover a failed captured message into a changed %s",
    async (change) => {
      clearChatHistory.mockResolvedValueOnce("completed");
      const { state, run } = startNewChat({
        newCommandText: "/btw Explain the original question",
        newCommandAttachments: [createStagedAttachment("stale-original-file")],
      });
      const newer = createStagedAttachment("new-owner-file");
      state.handleSendChat.mockImplementation((message, options) =>
        handleSendChat(state, message, options),
      );
      state.openSessionCompanion = async () => {
        if (change === "session") {
          state.sessionKey = "agent:main:other-chat";
        } else {
          state.connectionEpoch += 1;
        }
        state.handleChatDraftChange("Keep this new owner draft", []);
        state.chatAttachments = [newer];
        return false;
      };

      await expect(run).resolves.toBe(false);

      expect(state.chatMessage).toBe("Keep this new owner draft");
      expect(state.chatAttachments).toEqual([newer]);
      expect(state.chatQueue).toEqual([]);
      expect(listStoredChatOutboxes(state)).toEqual([]);
      expect(requestCalls(state.request, "chat.send")).toHaveLength(0);
    },
  );

  it("does not restore input already admitted to the outbox", async () => {
    clearChatHistory.mockResolvedValueOnce("completed");
    const { state, run } = startNewChat({ newCommandText: "Keep this admitted input" });
    state.handleSendChat.mockImplementationOnce(async (_message, options) => {
      options?.onOutboxAdmitted?.({ sessionKey: boardSessionKey, runId: "first-turn" });
      return false;
    });

    await expect(run).resolves.toBe(true);
    expect(state.chatMessage).toBe("");
    expect(state.chatAttachments).toEqual([]);
    expect(state.chatQueue).toEqual([]);
  });

  it.each(["send", "recovery"] as const)(
    "keeps a committed but unverified %s out of the composer",
    async (phase) => {
      const suffix = "Keep the unverified first message";
      const storage = createStorageMock();
      vi.stubGlobal("sessionStorage", storage);
      clearChatHistory.mockResolvedValueOnce(phase === "recovery" ? "uncertain" : "completed");
      const { state, run } = startNewChat({ newCommandText: suffix });
      if (phase === "recovery") {
        state.handleChatDraftChange("Keep this newer draft", []);
      }
      state.handleSendChat.mockImplementationOnce((message, options) =>
        handleSendChat(state, message, options),
      );
      const key = storageTargetForComposer(state).key;
      const originalGet = storage.getItem.bind(storage);
      const originalSet = storage.setItem.bind(storage);
      let committed = false;
      const reader = vi.spyOn(storage, "getItem").mockImplementation((target) => {
        if (target === key && committed) {
          throw new Error("Storage readback unavailable");
        }
        return originalGet(target);
      });
      vi.spyOn(storage, "setItem").mockImplementation((target, value) => {
        originalSet(target, value);
        if (target === key && value.includes('"queue":') && value.includes(suffix)) {
          committed = true;
        }
      });

      await expect(run).resolves.toBe(true);
      expect(committed).toBe(true);
      expect(requestCalls(state.request, "chat.send")).toHaveLength(0);
      expect(state.chatMessage).toBe(phase === "recovery" ? "Keep this newer draft" : "");
      expect(state.chatQueue).toHaveLength(1);
      expect(state.chatQueue[0]?.text).toBe(suffix);
      reader.mockRestore();
      const saved = listStoredChatOutboxes(state).flatMap((outbox) => outbox.queue);
      expect(saved).toHaveLength(1);
      expect(saved[0]?.text).toBe(suffix);
    },
  );

  it("resets the chat for plain /new while history it already loaded refreshes after a reply", async () => {
    clearChatHistory.mockResolvedValueOnce("completed");
    const { state, run } = startNewChat({ historyLoad: "refresh" });

    await expect(run).resolves.toBe(true);
    expect(clearChatHistory).toHaveBeenCalledWith(state);
    expect(state.chatError).toBeNull();
  });

  it("waits for the first history load before resetting the chat", async () => {
    const { state, run } = startNewChat({ historyLoad: "first" });

    await expect(run).resolves.toBe(false);
    expect(clearChatHistory).not.toHaveBeenCalled();
    expect(state.chatError).toBe(
      "Wait for the current reply and queued messages before starting a new session.",
    );
  });
});

describe("createCapturedChatSession on a chat without a board", () => {
  it.each([
    ["while history it already loaded refreshes after a reply", "refresh"],
    ["after the first history load failed", "first-failed"],
  ] as const)("opens the new chat for plain /new %s", async (_name, historyLoad) => {
    vi.useFakeTimers();
    try {
      const { state, run, onSessionChange, context } = startNewChat({
        preservesBoard: false,
        historyLoad,
      });

      await expect(run).resolves.toBe(true);
      expect(onSessionChange).toHaveBeenCalledWith("agent:main:new-chat");
      expect(consumePaneSessionHandoff(context, "pane", "agent:main:new-chat")).toMatchObject({
        draft: "",
      });
      expect(state.chatError).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
