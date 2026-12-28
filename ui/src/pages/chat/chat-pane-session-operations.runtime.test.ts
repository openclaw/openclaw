import { describe, expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../app/context.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { createCapturedChatSession } from "./chat-pane-session-operations.runtime.ts";
import type { ChatPageHost } from "./chat-state-host.ts";

const clearChatHistory = vi.hoisted(() => vi.fn());

vi.mock("./chat-history-clear.runtime.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat-history-clear.runtime.ts")>()),
  clearChatHistory,
}));

const boardSessionKey = "agent:main:moving-board";

function resetBoardChat(newCommandText: string, newCommandAttachments?: ChatAttachment[]) {
  const state = {
    sessionKey: boardSessionKey,
    chatAttachments: [] as ChatAttachment[],
    chatLoading: false,
    chatSending: false,
    chatRunId: null,
    chatStream: null,
    chatQueue: [],
    handleChatDraftChange: vi.fn(),
    composerDraftChanged: vi.fn(),
    handleSendChat: vi.fn(async () => {}),
  };
  const run = createCapturedChatSession({
    state: state as unknown as ChatPageHost,
    context: {} as ApplicationContext,
    sessions: {} as ApplicationContext["sessions"],
    paneId: "pane",
    isCurrent: () => true,
    onSessionChange: vi.fn(),
    previousSessionKey: boardSessionKey,
    expiredIncognito: false,
    preservesBoard: true,
    createParams: { agentId: "main" },
    newCommandText,
    newCommandAttachments,
    readCreateAccess: () => ({ allowed: true, requiredScope: "operator.write" }),
    confirmReset: async () => true,
    signal: new AbortController().signal,
  });
  return { state, run };
}

describe("createCapturedChatSession on a chat with a board", () => {
  it("sends the /new text and files from the composer after the reset completes", async () => {
    clearChatHistory.mockResolvedValueOnce("completed");
    const attachment = createStagedAttachment("board-new-att");
    const { state, run } = resetBoardChat("Write a checklist for moving house", [attachment]);
    let attachmentsAtSend: ChatAttachment[] = [];
    state.handleSendChat.mockImplementationOnce(async () => {
      attachmentsAtSend = state.chatAttachments;
    });

    await expect(run).resolves.toBe(true);
    expect(state.handleChatDraftChange).toHaveBeenCalledWith(
      "Write a checklist for moving house",
      [],
    );
    expect(state.handleSendChat).toHaveBeenCalledWith();
    expect(attachmentsAtSend).toEqual([
      expect.objectContaining({
        fileName: "brief.pdf",
        dataUrl: "data:application/pdf;base64,JVBERi0xLjQK",
      }),
    ]);
  });

  it("reports failure so the /new text is restored when the chat changes during the reset", async () => {
    clearChatHistory.mockImplementationOnce(async (host: { sessionKey: string }) => {
      host.sessionKey = "agent:main:other-chat";
      return "completed";
    });
    const { state, run } = resetBoardChat("Write a checklist for moving house");

    await expect(run).resolves.toBe(false);
    expect(state.handleChatDraftChange).not.toHaveBeenCalled();
    expect(state.handleSendChat).not.toHaveBeenCalled();
  });

  it("keeps the /new text in the composer unsent when the reset outcome is uncertain", async () => {
    clearChatHistory.mockResolvedValueOnce("uncertain");
    const { state, run } = resetBoardChat("Write a checklist for moving house");

    await expect(run).resolves.toBe(true);
    expect(state.handleChatDraftChange).toHaveBeenCalledWith(
      "Write a checklist for moving house",
      [],
    );
    expect(state.handleSendChat).not.toHaveBeenCalled();
  });
});
