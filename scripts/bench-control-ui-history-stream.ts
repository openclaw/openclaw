import { createServer } from "node:http";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";

export async function startHistoryStream() {
  let advance: (() => string) | undefined;
  const reserved = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        request.resume();
        if (request.method !== "POST" || request.url !== "/v1/responses") {
          response.writeHead(404).end();
          return;
        }
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
        });
        const send = (event: Record<string, unknown>) =>
          response.write(`data: ${JSON.stringify(event)}\n\n`);
        const id = "msg_history";
        send({
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id, role: "assistant", status: "in_progress", content: [] },
        });
        let count = 0;
        let text = "";
        const next = () => {
          const delta = `${count ? " " : ""}Part ${++count}.`;
          send({
            type: "response.output_text.delta",
            output_index: 0,
            content_index: 0,
            item_id: id,
            delta,
          });
          text += delta;
          return text;
        };
        advance = next;
        next();
        response.on("close", () => {
          if (advance === next) {
            advance = undefined;
          }
        });
      }),
  });
  return {
    advance: () => {
      if (!advance) {
        throw new Error("History stream is not connected");
      }
      return advance();
    },
    models: {
      catalogRefresh: { enabled: false },
      providers: {
        fixture: {
          api: "openai-responses" as const,
          apiKey: "synthetic-history-fixture",
          baseUrl: `http://127.0.0.1:${reserved.claim.port}/v1`,
          models: [
            {
              id: "history",
              name: "History fixture",
              contextWindow: 32000000,
              maxTokens: 65536,
              reasoning: false,
              input: ["text" as const],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    },
    async close() {
      reserved.listener.closeAllConnections();
      try {
        await reserved.releaseListener();
      } finally {
        await reserved.claim.release();
      }
    },
  };
}
