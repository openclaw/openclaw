import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../app/context.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { setChatHistoryLoad } from "./chat-history-state.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { createCapturedChatSession } from "./chat-pane-session-operations.runtime.ts";
import { consumePaneSessionHandoff } from "./chat-pane-shared.ts";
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
      requestHandlers: {},
    }),
    {
      handleChatDraftChange: vi.fn<ChatPageHost["handleChatDraftChange"]>(),
      composerDraftChanged: vi.fn(),
      handleSendChat: vi.fn<ChatPageHost["handleSendChat"]>(async (_message, options) => {
        options?.onInputHandled?.([]);
        return true;
      }),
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

  it("sends captured text and files without consuming a newer draft", async () => {
    const newerAttachment = createStagedAttachment("later-file");
    clearChatHistory.mockImplementationOnce(async (host: ChatPageHost) => {
      host.handleChatDraftChange("Keep this newer draft", []);
      host.chatAttachments = [newerAttachment];
      return "completed";
    });
    const { state, run } = startNewChat({
      newCommandText: "Write a checklist for moving house",
      newCommandAttachments: [createStagedAttachment("original-file")],
    });
    let sentText = "";
    let sentFiles: readonly ChatAttachment[] = [];
    state.handleSendChat.mockImplementationOnce(async (message, options) => {
      sentText = message ?? state.chatMessage;
      sentFiles = options?.attachmentsOverride ?? state.chatAttachments;
      options?.onInputHandled?.([]);
      return true;
    });

    await expect(run).resolves.toBe(true);
    expect(sentText).toBe("Write a checklist for moving house");
    expect(sentFiles).toEqual([
      expect.objectContaining({
        fileName: "brief.pdf",
        dataUrl: "data:application/pdf;base64,JVBERi0xLjQK",
      }),
    ]);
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

  it("retains the uncertain first message without replacing newer input", async () => {
    clearChatHistory.mockImplementationOnce(async (host: ChatPageHost) => {
      host.handleChatDraftChange("Keep this newer draft", []);
      return "uncertain";
    });
    const { state, run } = startNewChat({ newCommandText: "Write a checklist for moving house" });

    await expect(run).resolves.toBe(true);
    expect(state.chatMessage).toBe("Keep this newer draft");
    expect(state.chatQueue).toEqual([
      expect.objectContaining({ text: "Write a checklist for moving house", sendState: "failed" }),
    ]);
    expect(state.handleSendChat).not.toHaveBeenCalled();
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
