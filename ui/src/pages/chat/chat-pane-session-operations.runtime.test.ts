import { expectDefined } from "@openclaw/normalization-core/expect";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ApplicationContext } from "../../app/context.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import * as outboxPayloadStore from "../../lib/chat/outbox-payload-store.runtime.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { publishMcpAppContext } from "../../lib/mcp-app-context.ts";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { setChatHistoryLoad } from "./chat-history-state.ts";
import { findRequestPayload, makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { createCapturedChatSession } from "./chat-pane-session-operations.runtime.ts";
import { consumePaneSessionHandoff } from "./chat-pane-shared.ts";
import { retryQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { createChatWorkContextAttachment } from "./components/chat-work-context-attachment.ts";
import { handleChatDraftChange } from "./input-history.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

const clearChatHistory = vi.hoisted(() => vi.fn());

vi.mock("./chat-history-clear.runtime.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat-history-clear.runtime.ts")>()),
  clearChatHistory,
}));

const boardSessionKey = "agent:main:moving-board";

useChatSendBrowserFixture();

function showContext(
  state: Pick<ChatPageHost, "client" | "sessionKey" | "getWorkContext">,
  title: string,
) {
  state.getWorkContext = () => ({ page: "workboard", title, selection: title });
  publishMcpAppContext(expectDefined(state.client, "context client"), {
    viewId: "checklist",
    sessionKey: state.sessionKey,
    title,
    state: {
      updateId: title,
      content: [{ type: "resource_link", name: title, uri: "https://example.test/checklist" }],
    },
  });
}

function startNewChat({
  newCommandText,
  newCommandAttachments,
  preservesBoard = true,
  historyLoad,
  submitFromComposer = false,
  prepare,
  createSession,
}: {
  newCommandText?: string;
  newCommandAttachments?: ChatAttachment[];
  preservesBoard?: boolean;
  historyLoad?: "refresh" | "first" | "first-failed";
  submitFromComposer?: boolean;
  prepare?: (state: ReturnType<typeof makeChatHost>) => void;
  createSession?: () => Promise<string>;
} = {}) {
  const state = Object.assign(
    makeChatHost({
      sessionKey: boardSessionKey,
      currentSessionId: "board-session",
      chatLoading: historyLoad === "refresh" || historyLoad === "first",
      ...(submitFromComposer
        ? {
            chatMessage: "/new " + (newCommandText ?? ""),
            chatAttachments: newCommandAttachments ?? [],
          }
        : {}),
      requestHandlers: {
        "chat.history": () => idleChatHistory(boardSessionKey),
        "chat.send": { status: "ok" },
      },
    }),
    {
      handleChatDraftChange: vi.fn<ChatPageHost["handleChatDraftChange"]>(),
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
  const create = vi.fn(createSession ?? (async () => "agent:main:new-chat"));
  const onSessionChange = vi.fn(() => true);
  const context = { gateway: createApplicationGateway().gateway } as ApplicationContext;
  const params: Parameters<typeof createCapturedChatSession>[0] = {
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
  };
  if (submitFromComposer) {
    state.createChatSession = (text, attachments) =>
      createCapturedChatSession({
        ...params,
        newCommandText: text,
        newCommandAttachments: attachments,
      });
    state.handleSendChat.mockImplementation((message, options) =>
      handleSendChat(state, message, options),
    );
  }
  prepare?.(state);
  const run = submitFromComposer ? handleSendChat(state) : createCapturedChatSession(params);
  return { state, run, onSessionChange, context };
}

describe("createCapturedChatSession on a chat with a board", () => {
  beforeEach(() => {
    clearChatHistory.mockReset();
  });

  it("sends captured text, files and references without consuming a newer draft", async () => {
    const newerAttachment = { ...createStagedAttachment("later-file"), fileName: "later.pdf" };
    const originalContext = {
      page: "workboard",
      title: "Original item",
      detail: { item: "original" },
    };
    const originalReference = createChatWorkContextAttachment(originalContext);
    clearChatHistory.mockImplementationOnce(async (host: ChatPageHost) => {
      showContext(host, "Later work");
      host.handleChatDraftChange("Keep this newer draft", []);
      host.chatAttachments = [...host.chatAttachments, newerAttachment];
      return "completed";
    });
    const { state, run } = startNewChat({
      newCommandText: "Write a checklist for moving house",
      newCommandAttachments: [createStagedAttachment("original-file"), originalReference],
      submitFromComposer: true,
      prepare: (host) => showContext(host, "Original work"),
    });
    await run;
    const sends = requestCalls(state.request, "chat.send");
    expect(sends).toHaveLength(1);
    expect(state.autoRetryRunId).toEqual(expect.any(String));
    expect(sends[0]?.[1]).toMatchObject({
      idempotencyKey: state.autoRetryRunId,
      message: "Write a checklist for moving house",
      attachments: [{ fileName: "brief.pdf", content: "JVBERi0xLjQK" }],
      workContext: { ...originalContext, selection: "Original work" },
      appContext: [{ title: "Original work", uri: "https://example.test/checklist" }],
    });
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

  it("retains the uncertain first message and its context without replacing newer input", async () => {
    const originalContext = {
      page: "workboard",
      title: "Original work",
      selection: "Original work",
    };
    clearChatHistory.mockImplementationOnce(async (host: ChatPageHost) => {
      showContext(host, "Later work");
      host.handleChatDraftChange("Keep this newer draft", []);
      return "uncertain";
    });
    const { state, run } = startNewChat({
      newCommandText: "Write a checklist for moving house",
      prepare: (host) => showContext(host, "Original work"),
    });

    await expect(run).resolves.toBe(true);
    expect(state.chatMessage).toBe("Keep this newer draft");
    expect(state.chatQueue).toEqual([
      expect.objectContaining({ text: "Write a checklist for moving house", sendState: "failed" }),
    ]);
    expect(state.handleSendChat).not.toHaveBeenCalled();
    showContext(state, "Changed after reset");
    await retryQueuedChatMessage(state, state.chatQueue[0]!.id, { source: "user" });
    const sends = requestCalls(state.request, "chat.send");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.[1]).toMatchObject({
      message: "Write a checklist for moving house",
      workContext: originalContext,
      appContext: [{ title: "Original work", uri: "https://example.test/checklist" }],
    });
    expect(state.chatMessage).toBe("Keep this newer draft");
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

function deliverHandoff(context: ApplicationContext) {
  const sessionKey = "agent:main:new-chat";
  const handoff = expectDefined(
    consumePaneSessionHandoff(context, "pane", sessionKey),
    "captured handoff",
  );
  const destination = makeChatHost({
    sessionKey,
    currentSessionId: "new-session",
    chatMessage: handoff.draft,
    chatAttachments: handoff.attachments,
    requestHandlers: {
      "chat.history": () => idleChatHistory(sessionKey),
      "chat.send": { status: "ok" },
    },
  });
  onTestFinished(chatOutboxOwner(destination).subscribe(destination));
  const delivery = expectDefined(handoff.send, "captured sender")(destination, {
    state: undefined,
    presentationId: "captured-handoff",
    active: false,
    isConnected: false,
    headerOutcomeOwner: "",
    ownsHeaderOutcome: () => false,
  });
  return { destination, delivery };
}

describe("createCapturedChatSession on a chat without a board", () => {
  it("delivers the first text from memory when its storage writes are rejected", async () => {
    const { run, context } = startNewChat({
      preservesBoard: false,
      newCommandText: "First message",
      prepare: (state) => {
        state.chatMessage = "Keep this later draft";
      },
    });
    await run;
    let rejected = 0;
    for (const storage of [localStorage, sessionStorage]) {
      const write = storage.setItem.bind(storage);
      vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
        if (key.startsWith("openclaw.control.chatComposer.v4:")) {
          rejected++;
          throw new DOMException("Synthetic quota", "QuotaExceededError");
        }
        write(key, value);
      });
    }
    const { destination, delivery } = deliverHandoff(context);
    await delivery;
    expect(rejected).toBeGreaterThan(0);
    expect(requestCalls(destination.request, "chat.send").map(([, input]) => input)).toMatchObject([
      { message: "First message" },
    ]);
    expect(destination.chatMessage).toBe("Keep this later draft");
  });

  it("keeps submitted files through reconnect without newer input or removed references", async () => {
    const text = "Write a checklist for moving house";
    const nextSessionKey = "agent:main:new-chat";
    const started = Promise.withResolvers<void>();
    const created = Promise.withResolvers<string>();
    const file = (name: string): ChatAttachment => ({
      id: name,
      fileName: `${name}.pdf`,
      mimeType: "application/pdf",
      dataUrl: `data:application/pdf;base64,${btoa("%PDF-1.4\n" + name)}`,
    });
    const reference = createChatWorkContextAttachment({
      page: "workboard",
      title: "Removed work reference",
      selection: "Do not send this selection",
    });
    const { state, run, context } = startNewChat({
      preservesBoard: false,
      submitFromComposer: true,
      newCommandText: text,
      newCommandAttachments: [file("original"), reference],
      createSession: () => {
        started.resolve();
        return created.promise;
      },
    });
    await started.promise;
    expect(state.chatAttachments).toEqual([reference]);
    const newerFile = file("later");
    state.chatAttachments = [newerFile];
    state.handleChatDraftChange("Keep this newer draft", []);
    state.composerDraftChanged();
    created.resolve(nextSessionKey);
    await run;
    const saving = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    const write = outboxPayloadStore.writeOutboxPayload;
    vi.spyOn(outboxPayloadStore, "writeOutboxPayload").mockImplementation(async (...args) => {
      saving.resolve();
      await saved.promise;
      return write(...args);
    });
    const { destination, delivery } = deliverHandoff(context);
    const originalScope = destination.client!.recoveryScope;
    const scope = vi.spyOn(destination.client!, "recoveryScope", "get");
    let pendingId = "";
    try {
      await saving.promise;
      pendingId = expectDefined(destination.chatQueue[0], "pending first message").id;
      const ready = vi.spyOn(destination.client!, "recoveryScopeReady", "get");
      ready.mockReturnValue(false);
      chatOutboxOwner(destination).syncHost(destination);
      expect(destination.chatQueue).toEqual([]);
      ready.mockReturnValue(true);
      chatOutboxOwner(destination).syncHost(destination);
      expect(destination.chatQueue).toMatchObject([{ id: pendingId, sendState: "submitting" }]);
      await retryQueuedChatMessage(destination, pendingId, { source: "user" });
      expect(listStoredChatOutboxes(destination)).toEqual([]);
      scope.mockReturnValue("another-owner");
      chatOutboxOwner(destination).syncHost(destination);
      expect(destination.chatQueue).toEqual([]);
    } finally {
      saved.resolve();
      await delivery;
    }
    expect(requestCalls(destination.request, "chat.send")).toHaveLength(0);
    scope.mockReturnValue(originalScope);
    chatOutboxOwner(destination).syncHost(destination);
    expect(destination.chatQueue).toMatchObject([{ id: pendingId, sendState: "held" }]);
    await retryQueuedChatMessage(destination, pendingId, { source: "user" });
    expect(destination.chatMessage).toBe("Keep this newer draft");
    expect(destination.chatAttachments).toEqual([
      expect.objectContaining({
        fileName: "later.pdf",
        dataUrl: `data:application/pdf;base64,${btoa("%PDF-1.4\nlater")}`,
      }),
    ]);
    const sends = requestCalls(destination.request, "chat.send");
    expect(sends).toHaveLength(1);
    const payload = findRequestPayload(destination.request, "chat.send", "ordinary first send");
    expect(payload).toMatchObject({
      message: text,
      attachments: [{ fileName: "original.pdf", content: btoa("%PDF-1.4\noriginal") }],
    });
    expect(payload.workContext).toBeUndefined();
  });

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
