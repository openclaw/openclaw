import { afterEach, expect, it, vi } from "vitest";
import { handlePageGatewayEvent } from "./chat-state-events.test-support.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { createSessionEventState } from "./chat-state.test-support.ts";

function emitGatewayEvent(state: ChatPageHost, event: "session.message", payload: unknown) {
  handlePageGatewayEvent(state, { type: "event", event, payload });
}

afterEach(() => vi.restoreAllMocks());

it("shows a private send immediately during an active run and keeps one final reply", () => {
  const runId = "current-run";
  const { state } = createSessionEventState({ chatRunId: runId });
  const note = {
    role: "assistant",
    content: [{ type: "text", text: "Private note" }],
    provenance: { kind: "internal_system", sourceTool: "message" },
    openclawDeliveryMirror: { kind: "message-tool-source-reply", final: false },
    __openclaw: { id: "note", seq: 2 },
  };
  const sessionKey = state.sessionKey;
  emitGatewayEvent(state, "session.message", { sessionKey, hasActiveRun: true, message: note });
  expect(state.chatMessages).toEqual([note]);
  expect(state.chatRunId).toBe(runId);
  const message = { role: "assistant", content: [{ type: "text", text: "Done" }] };
  handlePageGatewayEvent(state, {
    type: "event",
    event: "chat",
    payload: { sessionKey, runId, state: "final", message },
  });
  emitGatewayEvent(state, "session.message", {
    sessionKey,
    hasActiveRun: false,
    runId,
    message: { ...message, __openclaw: { id: "answer", seq: 3, runId } },
  });
  expect(state.chatMessages).toMatchObject([note, message]);
});

it("applies a native plugin notice during an active run without consuming its stream", () => {
  const { state } = createSessionEventState({
    chatRunId: "current-run",
    chatStream: "Current partial reply",
  });
  const message = {
    role: "assistant",
    api: "openclaw-transcript",
    provider: "openclaw",
    model: "delivery-mirror",
    content: [{ type: "text", text: "Checkpoint saved" }],
    __openclaw: { id: "notice-42", seq: 2 },
    openclawDeliveryMirror: {
      kind: "plugin-notice",
      pluginId: "review",
      type: "checkpoint",
      viewVersion: 1,
      data: { recordId: "42" },
    },
  };
  emitGatewayEvent(state, "session.message", {
    sessionKey: state.sessionKey,
    hasActiveRun: true,
    messageId: "notice-42",
    messageSeq: 2,
    message,
  });
  expect(state.chatMessages).toEqual([message]);
  expect(state.chatStream).toBe("Current partial reply");
});

it.each(["current-run", "other-run"])(
  "retires only the matching CLI reply when persistence precedes completion (key=%s)",
  (persistedRunId) => {
    const { state } = createSessionEventState({
      chatRunId: "current-run",
      chatStream: "CLI answer",
      chatStreamStartedAt: 100,
    });
    const message = {
      role: "assistant",
      api: "cli",
      content: [{ type: "text", text: "CLI answer" }],
      __openclaw: {
        id: "saved-cli-reply",
        seq: 2,
        runId: "current-run",
        idempotencyKey: `cli-assistant:${persistedRunId}`,
      },
    };

    emitGatewayEvent(state, "session.message", {
      sessionKey: state.sessionKey,
      hasActiveRun: true,
      messageId: "saved-cli-reply",
      messageSeq: 2,
      message,
    });

    expect(state.chatMessages).toEqual([message]);
    expect(state.chatStream).toBe(persistedRunId === "current-run" ? null : "CLI answer");
    expect(state.chatStreamStartedAt).toBe(persistedRunId === "current-run" ? null : 100);
    expect(state.chatRunId).toBe("current-run");
  },
);

it("leaves the active run assistant message on the terminal stream path", () => {
  const currentUser = {
    role: "user",
    content: [{ type: "text", text: "Current prompt" }],
    __openclaw: { id: "current-user", idempotencyKey: "current-run:user", seq: 1 },
  };
  const { state } = createSessionEventState({
    chatMessages: [currentUser],
    chatRunId: "current-run",
    chatStream: "Current partial reply",
  });

  emitGatewayEvent(state, "session.message", {
    sessionKey: state.sessionKey,
    clientRunId: "current-run",
    hasActiveRun: true,
    messageId: "current-final",
    messageSeq: 2,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Current final reply" }],
      __openclaw: { id: "current-final", seq: 2 },
    },
  });

  expect(state.chatMessages).toEqual([currentUser]);
  expect(state.chatStream).toBe("Current partial reply");
});

it.each(
  ["commentary", "tool image", "tool text"].flatMap((kind) =>
    ["metadata", "conflicting envelope", "client correlation"].map((authority) => ({
      kind,
      authority,
    })),
  ),
)("checks active $kind ownership with $authority", ({ kind, authority }) => {
  const runId = "current-run";
  const currentUser = {
    role: "user",
    content: [{ type: "text", text: "Current prompt" }],
    __openclaw: { id: "current-user", idempotencyKey: `${runId}:user`, seq: 1 },
  };
  const message = {
    ...(kind === "commentary"
      ? {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "text", text: "Checking the repository." },
            { type: "toolCall", id: "exec-a", name: "exec", arguments: { command: "pwd" } },
          ],
        }
      : {
          role: "toolResult",
          toolCallId: "image-a",
          toolName: "read",
          content:
            kind === "tool image"
              ? [{ type: "image", artifactId: "image-artifact", mimeType: "image/png" }]
              : [{ type: "text", text: "Completed script output" }],
        }),
    __openclaw: {
      id: "current-message",
      seq: 2,
      ...(authority === "client correlation" ? {} : { runId }),
    },
  };
  const { state } = createSessionEventState({
    chatMessages: [currentUser],
    chatRunId: runId,
    chatStream: "Continuing the current reply.",
  });

  emitGatewayEvent(state, "session.message", {
    sessionKey: state.sessionKey,
    ...(authority === "conflicting envelope" ? { runId: "other-run" } : {}),
    ...(authority === "client correlation" ? { clientRunId: runId } : {}),
    hasActiveRun: true,
    messageId: message["__openclaw"].id,
    messageSeq: message["__openclaw"].seq,
    message,
  });

  expect(state.chatMessages).toEqual([currentUser, ...(authority === "metadata" ? [message] : [])]);
  expect(state.chatRunId).toBe(runId);
  expect(state.chatStream).toBe("Continuing the current reply.");
});

it.each([
  "producer metadata",
  "producer envelope",
  "conflicting envelope",
  "client correlation",
  "missing identity",
  "missing sequence",
  "imported",
  "ordinary assistant",
  "final source reply",
  "missing finality",
  "non-assistant",
])("checks unadopted source reply ownership with %s", (authority) => {
  const runId = "setup-run";
  const message = {
    role: authority === "non-assistant" ? "toolResult" : "assistant",
    content: [{ type: "text", text: "Available to install." }],
    ...(authority === "ordinary assistant"
      ? {}
      : {
          openclawDeliveryMirror: {
            kind: "message-tool-source-reply",
            ...(authority === "missing finality"
              ? {}
              : { final: authority === "final source reply" }),
          },
        }),
    __openclaw: {
      ...(authority === "missing identity" ? {} : { id: "setup-card" }),
      ...(authority === "missing sequence" ? {} : { seq: 2 }),
      ...(["client correlation", "producer envelope"].includes(authority) ? {} : { runId }),
      ...(authority === "imported" ? { importedFrom: "test-provider" } : {}),
    },
  };
  const { state } = createSessionEventState({
    chatRunId: null,
    chatStream: "Unowned stream remains untouched.",
    chatStreamStartedAt: 100,
  });
  emitGatewayEvent(state, "session.message", {
    sessionKey: state.sessionKey,
    hasActiveRun: true,
    ...(authority === "conflicting envelope" ? { runId: "other-run" } : {}),
    ...(authority === "producer envelope" ? { runId } : {}),
    ...(authority === "client correlation" ? { clientRunId: runId } : {}),
    message,
  });
  const accepted = ["producer metadata", "producer envelope"].includes(authority);
  expect(state.chatMessages).toEqual(
    accepted ? [{ ...message, __openclaw: { ...message["__openclaw"], runId } }] : [],
  );
  expect(state.chatRunId).toBeNull();
  expect(state.chatStream).toBe("Unowned stream remains untouched.");
  expect(state.chatStreamStartedAt).toBe(100);
});
