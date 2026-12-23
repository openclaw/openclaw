import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../shared/assistant-display-content.js";
import type { ChatCanvasBlock } from "./chat-display-projection.canvas.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";
import { broadcastChatTerminal } from "./server-methods/chat-broadcast.js";
import { rememberSteeredConsultSpokenText } from "./server-methods/chat-steered-consult-voice-final.js";

type Harness = ReturnType<typeof createAgentEventTestHarness>;

function finalTexts(calls: unknown[][], connId?: string) {
  return calls
    .filter(
      ([event, payload, target]) =>
        event === "chat" &&
        (payload as { state?: string }).state === "final" &&
        (connId === undefined || (target instanceof Set && target.has(connId))),
    )
    .map(([, payload]) => {
      const message = (payload as { message?: { text?: unknown; content?: unknown } }).message;
      if (typeof message?.text === "string") {
        return message.text;
      }
      return Array.isArray(message?.content)
        ? message.content
            .map((block: { text?: unknown }) => (typeof block.text === "string" ? block.text : ""))
            .join("")
        : null;
    });
}

async function emitAnswer(gateway: Harness, runId: string) {
  await gateway.emit(
    runId,
    "assistant",
    { itemId: "m1", text: "Steered reply.", delta: "Steered reply." },
    { seq: 1 },
  );
  await gateway.emit(runId, "tool", { phase: "start", name: "read", toolCallId: "t1" }, { seq: 2 });
  await gateway.emit(
    runId,
    "assistant",
    { itemId: "m2", text: "Final report.", delta: "Final report." },
    { seq: 3 },
  );
}

describe("lifecycle final of a voice consult with a spoken steered reply", () => {
  it("sends the shortened final to the Talk connection and the full final to everyone else", async () => {
    const gateway = createAgentEventTestHarness();
    gateway.register("voice-run", "main", "voice-run");
    rememberSteeredConsultSpokenText("voice-run", "talk-conn", "Steered reply.");
    await emitAnswer(gateway, "voice-run");
    await gateway.end("voice-run", 4);

    const [full] = finalTexts(gateway.broadcast.mock.calls);
    expect(full).toContain("Steered reply.");
    expect(full).toContain("Final report.");
    const fullFinal = gateway.broadcast.mock.calls.find(
      ([event, payload]) => event === "chat" && (payload as { state?: string }).state === "final",
    );
    expect(fullFinal?.[2]).toMatchObject({ excludeConnIds: new Set(["talk-conn"]) });
    expect(finalTexts(gateway.broadcastToConnIds.mock.calls, "talk-conn")).toEqual([
      "Final report.",
    ]);
    expect(finalTexts(gateway.broadcast.mock.calls)).toHaveLength(1);
  });

  it("keeps the final unchanged when it does not repeat the spoken reply", async () => {
    const gateway = createAgentEventTestHarness();
    gateway.register("voice-run-2", "main", "voice-run-2");
    rememberSteeredConsultSpokenText("voice-run-2", "talk-conn", "Something else.");
    await emitAnswer(gateway, "voice-run-2");
    await gateway.end("voice-run-2", 4);
    expect(finalTexts(gateway.broadcastToConnIds.mock.calls, "talk-conn")).toEqual([]);
    expect(finalTexts(gateway.broadcast.mock.calls)).toHaveLength(1);
  });

  it("shortens a final whose publication waits for the transcript exactly once", async () => {
    const gateway = createAgentEventTestHarness();
    gateway.register("voice-run-3", "main", "voice-run-3");
    rememberSteeredConsultSpokenText("voice-run-3", "talk-conn", "Steered reply.");
    await emitAnswer(gateway, "voice-run-3");
    const publication = createDeferred<boolean>();
    gateway.handler.retireTranscript(
      {
        sessionKey: "main",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Earlier persisted text." }],
          timestamp: Date.now(),
          idempotencyKey: "persisted-item",
          __openclaw: { runId: "voice-run-3" },
        },
      },
      publication.promise,
    );
    await gateway.end("voice-run-3", 4);
    expect(finalTexts(gateway.broadcast.mock.calls)).toEqual([]);
    expect(finalTexts(gateway.broadcastToConnIds.mock.calls)).toEqual([]);

    publication.resolve(true);
    await expect.poll(() => finalTexts(gateway.broadcast.mock.calls)).toHaveLength(1);
    expect(finalTexts(gateway.broadcastToConnIds.mock.calls, "talk-conn")).toEqual([
      "Final report.",
    ]);
  });

  it("keeps the full display while speaking only the rest on the lifecycle path", async () => {
    const gateway = createAgentEventTestHarness();
    gateway.register("voice-run-4", "main", "voice-run-4");
    rememberSteeredConsultSpokenText("voice-run-4", "talk-conn", "Steered reply.");
    gateway.chatRunState.getOrCreate("voice-run-4").canvasBlocks = [CANVAS];
    await gateway.emit(
      "voice-run-4",
      "assistant",
      { itemId: "m1", text: "Steered reply.", delta: "Steered reply." },
      { seq: 1 },
    );
    await gateway.emit("voice-run-4", "tool", { phase: "start", name: "read" }, { seq: 2 });
    await gateway.emit(
      "voice-run-4",
      "assistant",
      { itemId: "m2", text: CODE_ANSWER, delta: CODE_ANSWER },
      { seq: 3 },
    );
    await gateway.end("voice-run-4", 4);
    const full = finalMessages(gateway.broadcast.mock.calls)[0]!;
    const voice = finalMessages(gateway.broadcastToConnIds.mock.calls, "talk-conn")[0]!;
    expectVoiceAndDisplay(full, voice);
  });

  it("keeps the full display while speaking only the rest on the chat-send path", () => {
    const broadcast = vi.fn();
    const broadcastToConnIds = vi.fn();
    rememberSteeredConsultSpokenText("voice-run-5", "talk-conn", "Steered reply.");
    const message = {
      role: "assistant",
      content: [{ type: "text", text: `Steered reply.\n\n${CODE_ANSWER}` }, CANVAS],
      text: `Steered reply.\n\n${CODE_ANSWER}`,
      timestamp: 1,
      stopReason: "stop",
    };
    broadcastChatTerminal({
      context: {
        broadcast,
        broadcastToConnIds,
        nodeSendToSession: vi.fn(),
        agentRunSeq: new Map(),
      },
      runId: "voice-run-5",
      sessionKey: "agent:main:main",
      terminalEntry: undefined,
      state: "final",
      message,
    });
    const full = finalMessages(broadcast.mock.calls)[0]!;
    const voice = finalMessages(broadcastToConnIds.mock.calls, "talk-conn")[0]!;
    expect(broadcast.mock.calls[0]?.[2]).toMatchObject({ excludeConnIds: new Set(["talk-conn"]) });
    expectVoiceAndDisplay(full, voice);
  });
});

const CODE_ANSWER = "Here is the fix:\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```";
const CANVAS: ChatCanvasBlock = {
  type: "canvas",
  preview: {
    kind: "canvas",
    surface: "assistant_message",
    render: "url",
    url: "/__openclaw__/canvas/documents/voice/index.html",
    viewId: "voice",
    sandbox: "scripts",
  },
  rawText: null,
};

function finalMessages(calls: unknown[][], connId?: string) {
  return calls
    .filter(
      ([event, payload, target]) =>
        event === "chat" &&
        (payload as { state?: string }).state === "final" &&
        (connId === undefined || (target instanceof Set && target.has(connId))),
    )
    .map(([, payload]) => (payload as { message: Record<string, unknown> }).message);
}

function expectVoiceAndDisplay(full: Record<string, unknown>, voice: Record<string, unknown>) {
  const fullText = JSON.stringify(full.content);
  expect(fullText).toContain("Steered reply.");
  expect(fullText).toContain("const a = 1;\\n\\nconst b = 2;");
  expect(full.content).toEqual(
    expect.arrayContaining([expect.objectContaining({ type: "canvas" })]),
  );
  expect(voice[ASSISTANT_DISPLAY_CONTENT_FIELD]).toEqual(full.content);
  expect(voice.content).toEqual([{ type: "text", text: CODE_ANSWER }]);
  expect(voice).not.toHaveProperty("text");
}
