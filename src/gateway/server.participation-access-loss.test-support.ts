import type { ServerResponse } from "node:http";
import { expect, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import type { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

await Promise.all([
  import("../agents/core-coding-tools.js"),
  import("../agents/embedded-agent-runner/run/attempt.js"),
  import("../agents/openclaw-tools.js"),
  import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
  import("./server-chat.js"),
  import("./server-cron.js"),
  import("./server-methods/chat-send-external-entry.js"),
]);

export type Fixture = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];
type ChatEvent = { runId?: string; state?: string; stopReason?: string };

const HELD = /Reply to (hold-[a-z-]+)/g;

export function holdReplies(fixture: Fixture) {
  const open = new Map<string, () => void>();
  fixture.providerReplies.reply = (body, response: ServerResponse) => {
    const id = body.includes("Generate a concise session title")
      ? undefined
      : [...body.matchAll(HELD)].at(-1)?.[1];
    if (!id) {
      writeOpenAiResponsesText(response, { text: "Done.", messageId: "m", responseId: "r" });
      return;
    }
    const item = { type: "message", id: `msg-${id}`, role: "assistant" };
    response.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
    for (const event of [
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      {
        type: "response.output_text.delta",
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        delta: `partial ${id}`,
      },
    ]) {
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    response.once("close", () => open.delete(id));
    open.set(id, () => {
      const message = {
        ...item,
        status: "completed",
        content: [{ type: "output_text", text: `partial ${id}`, annotations: [] }],
      };
      for (const event of [
        { type: "response.output_item.done", output_index: 0, item: message },
        {
          type: "response.completed",
          response: {
            id: `response-${id}`,
            status: "completed",
            output: [message],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ]) {
        response.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      response.end("data: [DONE]\n\n");
      open.delete(id);
    });
  };
  return {
    release(id: string) {
      open.get(id)?.();
    },
    held: (id: string) => open.has(id),
  };
}

export function chatEvents(
  fixture: Fixture,
  runId: string,
  client: "sender" | "invited" = "sender",
): ChatEvent[] {
  return fixture.events[client].flatMap((event) =>
    event.event === "chat" && (event.payload as ChatEvent)?.runId === runId
      ? [event.payload as ChatEvent]
      : [],
  );
}

export const until = (predicate: () => boolean, what: string) =>
  vi.waitFor(() => expect(predicate(), what).toBe(true), { timeout: 10_000 });

export async function startHeld(
  fixture: Fixture,
  signal: AbortSignal,
  who: "sender" | "invited",
  sessionKey: string,
  id: string,
) {
  await fixture[who].request(
    "chat.send",
    { agentId: "main", sessionKey, message: `Reply to ${id}`, idempotencyKey: id },
    { signal },
  );
}
