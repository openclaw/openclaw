import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import {
  bindAgentRunTerminalMessageId,
  readAgentRunTerminalMessageId,
} from "../agents/agent-run-terminal-message.js";
import {
  buildRunEntryTerminal,
  resolveRunEntryTerminalOutcome,
} from "../agents/embedded-agent-runner/run-entry-terminal.js";
import {
  assistantMessage,
  attemptResult,
  prepareAttempt,
} from "../agents/embedded-agent-runner/run/terminal-preparation.test-support.js";
import { createAgentLifecycleTerminalBackstop } from "../auto-reply/reply/agent-lifecycle-terminal.js";
import {
  bindAgentAssistantSource,
  captureAgentRunLifecycleGeneration,
  onAgentEvent,
  type AgentEventPayload,
} from "../infra/agent-events.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { resolveEventNotificationIntent } from "./notification-intent.js";
import { prepareAgentWirePayload } from "./server-chat-live-text.js";
import { createChatRunState } from "./server-chat-state.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";

// mock-isolation: the terminal path reads runtime config, which is not under test.
vi.mock("../config/io.js", () => ({ getRuntimeConfig: () => ({}) }));
// mock-isolation: the terminal path reads session rows from the store worker, not under test.
vi.mock("./session-utils-store-worker.js", () => ({ loadGatewaySessionRow: () => null }));

afterEach(() => {
  clearAgentRunContext("run-managed-media");
  clearAgentRunContext("run-committed-final");
});

it("marks a media-only reply as replied on its notification facts", async () => {
  registerAgentRunContext("run-managed-media", { sessionKey: "session-managed-media" });
  const h = createAgentEventTestHarness();
  h.registerNamed("managed-media");
  await h.emit(
    "run-managed-media",
    "assistant",
    {
      text: "MEDIA:./attachment-catalog-tiny/demo.jpg",
      managedMediaUrls: ["./attachment-catalog-tiny/demo.jpg"],
    },
    { seq: 1 },
  );
  await h.emit(
    "run-managed-media",
    "lifecycle",
    bindAgentRunTerminalMessageId({ phase: "end", stopReason: "stop" }, "saved-media"),
    { seq: 2 },
  );
  const [, payload, opts] = h.chat().at(-1)!;
  expect(payload).toMatchObject({ state: "final", message: undefined });
  expect(opts?.notificationRun).toMatchObject({
    automation: false,
    replied: true,
    completionMessageId: "id:saved-media",
  });
  expect(
    resolveEventNotificationIntent("chat", payload, { ...opts, agentId: "main" })?.completion,
  ).toMatchObject({
    runId: "client-managed-media",
    messageId: "id:saved-media",
  });
});

it("publishes the committed final identity for completion notifications", async () => {
  const runId = "run-committed-final";
  registerAgentRunContext(runId, { sessionKey: "session-committed-final" });
  const h = createAgentEventTestHarness();
  h.registerNamed("committed-final");
  await h.emit(runId, "assistant", { text: "Final reply" }, { seq: 1 });
  await h.emit(
    runId,
    "lifecycle",
    bindAgentRunTerminalMessageId({ phase: "end", stopReason: "stop" }, "saved-final"),
    { seq: 2 },
  );
  expect(h.chat().at(-1)?.[1]).toMatchObject({
    state: "final",
    message: { __openclaw: { id: "saved-final", runId: "client-committed-final" } },
  });
});

it("keeps the saved reply ID out of plugin lifecycle events and Gateway agent frames", async () => {
  const runId = "run-lifecycle-private";
  registerAgentRunContext(runId, {
    sessionKey: "session-lifecycle-private",
    completionSource: "reply-dispatch",
  });
  const events: AgentEventPayload[] = [];
  const unsubscribe = onAgentEvent((event) => {
    if (event.runId === runId && event.stream === "lifecycle") {
      events.push(event);
    }
  });
  const state = createChatRunState();
  try {
    const assistant = assistantMessage("stop");
    bindAgentAssistantSource(assistant, {
      committedMessageId: "saved-private",
      committedMessageSeq: 3,
    });
    const prepared = await prepareAttempt({
      attempt: attemptResult({}, assistant),
      currentAttemptCompletedAssistant: assistant,
      runParams: { runId },
    });
    const result = { payloads: [], meta: { durationMs: 0, agentMeta: prepared.agentMeta } };
    const terminal = buildRunEntryTerminal({
      result,
      outcome: resolveRunEntryTerminalOutcome({ result, fallbackExhausted: false }),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      runId,
      requested: { provider: "openai", model: "gpt-5.4" },
      sessionId: "session-1",
    });
    const backstop = createAgentLifecycleTerminalBackstop({
      runId,
      getLifecycleGeneration: () => captureAgentRunLifecycleGeneration(runId),
      resolveTerminationFields: () => ({}),
    });
    backstop.emit("end", result, terminal.metadata);
    const event = expectDefined(events.at(-1), "public lifecycle event");
    expect(event.data.phase).toBe("end");
    expect(readAgentRunTerminalMessageId(event.data)).toBe("saved-private");
    expect(event.data).not.toHaveProperty("assistantTranscriptMessageId");
    expect(JSON.stringify(event)).not.toContain("saved-private");
    const wire = prepareAgentWirePayload(event, "client-private", state, () => true);
    expect(wire.runId).toBe("client-private");
    expect(wire.data).not.toHaveProperty("assistantTranscriptMessageId");
    expect(JSON.stringify(wire)).not.toContain("saved-private");
  } finally {
    unsubscribe();
    state.clear();
    clearAgentRunContext(runId);
  }
});
