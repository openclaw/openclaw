/* @vitest-environment jsdom */

import { afterEach, describe, expect, it } from "vitest";
import { handleChatGatewayEvent } from "../chat-gateway.ts";
import type { ChatState } from "../chat-state-contract.ts";
import { rememberLiveTerminalRun } from "../terminal-message-identity.ts";
import { createMessageGroupHarness } from "./chat-message-native.test-support.tsx";
import { buildItems } from "./chat-message-render.test-support.tsx";
import {
  createAssistantMessage,
  createMessageGroup,
  createUserMessage,
} from "./chat-message.test-support.ts";

const container = document.createElement("div");
const view = createMessageGroupHarness(container);
afterEach(() => view.unmount());

function renderReply(message: unknown, isStreaming = false) {
  view.render(createMessageGroup(message, "assistant", { isStreaming }), {
    showReasoning: false,
  });
}

describe("interrupted assistant replies", () => {
  it.each([
    {
      name: "reloaded aborted",
      metadata: {
        openclawAbort: { aborted: true, origin: "rpc", runId: "stopped-run" },
        stopReason: "stop",
      },
      interrupted: true,
    },
    { name: "timed out", metadata: { stopReason: "timeout" }, interrupted: true },
    { name: "completed", metadata: { stopReason: "stop" }, interrupted: false },
  ])("marks $name replies from their recorded outcome", ({ metadata, interrupted }) => {
    renderReply(createAssistantMessage("From the earliest river", metadata));
    expect(container.querySelector(".chat-bubble")?.textContent).toContain(
      "From the earliest river",
    );
    expect(container.querySelector(".chat-bubble [role=status]")?.textContent?.trim() ?? null).toBe(
      interrupted ? "Interrupted" : null,
    );
  });

  it.each([
    ["an uncovered tail", [{ type: "text", text: "Example Noo" }]],
    ["nothing uncovered", []],
  ])("keeps the stopped row with %s in the thread and draws its label", (_name, content) => {
    const stopped = createAssistantMessage(content, {
      timestamp: 2,
      openclawAbort: { aborted: true, origin: "rpc", runId: "run-1" },
      stopReason: "stop",
    });
    const items = buildItems({
      messages: [
        createUserMessage("Check the orders.", { timestamp: 0 }),
        createAssistantMessage("Checking orders.", { timestamp: 1 }),
        stopped,
      ],
    });
    const rows = items.flatMap((item) => (item.kind === "group" ? item.messages : []));
    expect(
      rows.filter(({ message }) => Object.hasOwn(message as object, "openclawAbort")),
    ).toHaveLength(1);

    renderReply(stopped);
    expect(container.querySelector(".chat-bubble [role=status]")?.textContent?.trim()).toBe(
      "Interrupted",
    );
  });

  it.each([
    ["timed out", () => createAssistantMessage([], { timestamp: 2, stopReason: "timeout" })],
    [
      "live error",
      () => rememberLiveTerminalRun(createAssistantMessage([], { timestamp: 2 }), "run-1", "error"),
    ],
  ])("does not keep an empty %s row as a marker-only bubble", (_name, create) => {
    const empty = create();
    const items = buildItems({
      messages: [
        createUserMessage("Check the orders.", { timestamp: 0 }),
        createAssistantMessage("Checking orders.", { timestamp: 1 }),
        empty,
      ],
    });
    const rows = items.flatMap((item) => (item.kind === "group" ? item.messages : []));
    expect(rows.some(({ message }) => message === empty)).toBe(false);

    renderReply(empty);
    expect(container.querySelector(".chat-bubble")).toBeNull();
  });

  it.each([
    {
      name: "assistant payload",
      message: createAssistantMessage([{ type: "text", text: "Partial reply" }]),
    },
    { name: "no payload", message: undefined },
  ])("marks a live stopped reply with $name", ({ message }) => {
    const state: ChatState = {
      client: null,
      connected: true,
      connectionEpoch: 0,
      sessionKey: "main",
      chatLoading: false,
      chatHistoryPagination: { hasMore: false },
      chatMessages: [],
      chatVerboseLevel: null,
      chatSending: false,
      chatMessage: "",
      chatAttachments: [],
      chatQueue: [],
      chatRunId: "stopped-run",
      chatStream: "Partial reply",
      chatStreamStartedAt: 100,
      chatStreamSegments: [],
      chatToolMessages: [],
      toolStreamById: new Map(),
      toolStreamOrder: [],
      lastError: null,
      hello: null,
    };
    renderReply(createAssistantMessage(state.chatStream), true);
    expect(container.querySelector(".chat-bubble [role=status]")).toBeNull();

    handleChatGatewayEvent(state, {
      sessionKey: "main",
      runId: "stopped-run",
      state: "aborted",
      message,
    });
    expect(state.chatRunId).toBeNull();
    expect(state.chatStream).toBeNull();
    expect(state.chatMessages).toHaveLength(1);
    renderReply(state.chatMessages[0]);
    expect(container.querySelector(".chat-bubble")?.textContent).toContain("Partial reply");
    expect(container.querySelector(".chat-bubble [role=status]")?.textContent?.trim()).toBe(
      "Interrupted",
    );
  });
});
