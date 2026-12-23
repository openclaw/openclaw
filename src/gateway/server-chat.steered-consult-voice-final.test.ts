import { describe, expect, it } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";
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
});
