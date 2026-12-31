import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../app/context.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { storageTargetForComposer } from "../../lib/chat/outbox-store.ts";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { setChatHistoryLoad } from "./chat-history-state.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { createCapturedChatSession } from "./chat-pane-session-operations.runtime.ts";
import { consumePaneSessionHandoff } from "./chat-pane-shared.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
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
}: {
  newCommandText?: string;
  newCommandAttachments?: ChatAttachment[];
  preservesBoard?: boolean;
  historyLoad?: "refresh" | "first" | "first-failed";
} = {}) {
  const state = Object.assign(
    makeChatHost({
      sessionKey: boardSessionKey,
      currentSessionId: "board-session",
      chatLoading: historyLoad === "refresh" || historyLoad === "first",
      requestHandlers: {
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
  const run = createCapturedChatSession({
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
    newCommandText,
    newCommandAttachments,
    readCreateAccess: () => ({ allowed: true, requiredScope: "operator.write" }),
    confirmReset: async () => true,
    signal: new AbortController().signal,
  });
  return { state, run, onSessionChange, context };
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

  it.each(["uncertain", "rejected", "unavailable", "queued-failure"] as const)(
    "recovers the unsent /new text and files without replacing newer input when %s",
    async (outcome) => {
      const attachment = createStagedAttachment("unsent-new-att");
      for (const newerDraft of ["", "Keep this newer draft"]) {
        clearChatHistory.mockResolvedValueOnce(outcome === "uncertain" ? "uncertain" : "completed");
        const { state, run } = startNewChat({
          newCommandText: "Write a checklist for moving house",
          newCommandAttachments: [attachment],
        });
        state.chatMessage = newerDraft;
        state.handleSendChat.mockImplementationOnce(async (_message, options) => {
          if (outcome === "queued-failure") {
            options?.onOutboxAdmitted?.({ sessionKey: boardSessionKey, runId: "first-turn" });
          }
          return outcome === "unavailable" ? undefined : false;
        });

        await expect(run).resolves.toBe(true);
        const restoresDraft = !newerDraft && outcome !== "queued-failure";
        expect(state.chatMessage).toBe(
          restoresDraft ? "Write a checklist for moving house" : newerDraft,
        );
        expect(state.chatAttachments).toEqual(
          restoresDraft ? [expect.objectContaining({ fileName: "brief.pdf" })] : [],
        );
        expect(state.handleSendChat).toHaveBeenCalledTimes(outcome === "uncertain" ? 0 : 1);
      }
    },
  );

  it("keeps a committed but unverified first message out of the composer", async () => {
    const suffix = "Keep the unverified first message";
    const storage = createStorageMock();
    vi.stubGlobal("sessionStorage", storage);
    clearChatHistory.mockResolvedValueOnce("completed");
    const { state, run } = startNewChat({ newCommandText: suffix });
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
    expect(state.chatMessage).toBe("");
    expect(state.chatQueue).toHaveLength(1);
    expect(state.chatQueue[0]?.text).toBe(suffix);
    reader.mockRestore();
    const saved = listStoredChatOutboxes(state).flatMap((outbox) => outbox.queue);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.text).toBe(suffix);
  });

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
