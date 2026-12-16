import { setImmediate } from "node:timers/promises";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import {
  startSse,
  withServer,
  writeSse,
} from "../../ai/src/transports/openai-completions-suite.test-support.js";
import { createOpenAICompletionsTransportStreamFn } from "../../ai/src/transports/openai-completions-transport.js";
import {
  makeCompletionsChunk,
  makeCompletionsModel,
} from "../../ai/src/transports/openai-completions.test-support.js";
import * as fixtures from "./agent-loop.test-support.js";
import type { AgentTool } from "./types.js";

const callStart = makeCompletionsChunk({
  role: "assistant",
  tool_calls: [
    { index: 0, id: "call_1", type: "function", function: { name: "record", arguments: "" } },
  ],
});
const argumentChunk = (text: string) =>
  makeCompletionsChunk({ tool_calls: [{ index: 0, function: { arguments: text } }] });

function recordTool(calls: unknown[]): AgentTool {
  return {
    name: "record",
    label: "record",
    description: "record",
    parameters: Type.Object({ code: Type.String() }),
    execute: async (_id, args) => {
      calls.push(args);
      return { content: [{ type: "text", text: "recorded" }], details: {} };
    },
  };
}

describe("degenerate tool-call arguments through Chat Completions", () => {
  it("stops a tool call whose arguments grow 2 KiB of whitespace", async () => {
    let whitespaceSent = 0;
    let requests = 0;
    const closed = Promise.withResolvers<void>();
    const calls: unknown[] = [];
    let streaming = Promise.resolve();
    await withServer(
      (_req, res) => {
        requests += 1;
        startSse(res);
        if (requests > 1) {
          writeSse(res, makeCompletionsChunk({ role: "assistant", content: "done" }));
          writeSse(res, makeCompletionsChunk({}, "stop"));
          res.end("data: [DONE]\n\n");
          return;
        }
        res.on("close", () => closed.resolve());
        writeSse(res, callStart);
        writeSse(res, argumentChunk('{"code":"return 1;"'));
        streaming = (async () => {
          for (let index = 0; whitespaceSent < 2 * 1024 && !res.destroyed; index += 1) {
            writeSse(res, argumentChunk(index % 2 ? "     " : "\n"));
            whitespaceSent += index % 2 ? 5 : 1;
            await setImmediate();
          }
          if (!res.destroyed) {
            writeSse(res, argumentChunk("}"));
            writeSse(res, makeCompletionsChunk({}, "tool_calls"));
          }
          res.end("data: [DONE]\n\n");
        })();
      },
      async (baseUrl) => {
        const { run } = fixtures.captureToolLoop({
          tools: [recordTool(calls)],
          config: { model: makeCompletionsModel({ baseUrl }), apiKey: "synthetic-test-key" },
          streamFn: createOpenAICompletionsTransportStreamFn(),
        });
        const messages = await run;
        await closed.promise;
        await streaming;
        expect(messages.at(-1)).toMatchObject({
          role: "assistant",
          stopReason: "error",
          errorCode: "degenerate_output",
          diagnostics: [
            {
              type: "degenerate_output",
              details: { toolName: "record" },
            },
          ],
        });
        const recorded = JSON.stringify(messages.at(-1));
        expect(recorded).not.toContain('"type":"toolCall"');
        expect(recorded).not.toContain("return 1;");
      },
    );
    expect(calls).toEqual([]);
    expect(requests).toBe(1);
  });

  it("runs legitimate arguments: indented heredoc, base64 with escaped newlines, padded lines", async () => {
    const heredoc = [
      "cat <<'EOF' > script.py",
      "def main():",
      "        if True:",
      "                return 1",
      "EOF",
    ].join("\n");
    const base64 = Array.from({ length: 40 }, (_, line) =>
      Buffer.alloc(57, line).toString("base64"),
    ).join("\n");
    const code = [heredoc, base64, `name${" ".repeat(200)}|`, `wide${" ".repeat(1023)}|`].join(
      "\n",
    );
    const args = JSON.stringify({ code });
    const calls: unknown[] = [];
    await withServer(
      (_req, res) => {
        startSse(res);
        if (calls.length > 0) {
          writeSse(res, makeCompletionsChunk({ role: "assistant", content: "done" }));
          writeSse(res, makeCompletionsChunk({}, "stop"));
        } else {
          writeSse(res, callStart);
          for (let offset = 0; offset < args.length; offset += 16) {
            writeSse(res, argumentChunk(args.slice(offset, offset + 16)));
          }
          writeSse(res, makeCompletionsChunk({}, "tool_calls"));
        }
        res.end("data: [DONE]\n\n");
      },
      async (baseUrl) => {
        const { run } = fixtures.captureToolLoop({
          tools: [recordTool(calls)],
          config: { model: makeCompletionsModel({ baseUrl }), apiKey: "synthetic-test-key" },
          streamFn: createOpenAICompletionsTransportStreamFn(),
        });
        const messages = await run;
        expect(messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
      },
    );
    expect(calls).toEqual([{ code }]);
  });
});

describe("whitespace-only text and reasoning through Chat Completions", () => {
  it.each([
    { block: "text", delta: (text: string) => ({ content: text }) },
    { block: "reasoning", delta: (text: string) => ({ reasoning_content: text }) },
  ])("stops a $block block that only grows whitespace", async ({ delta }) => {
    let whitespaceSent = 0;
    let whitespacePublished = 0;
    let requests = 0;
    const chunksPerBatch = 200;
    let previousBatchEnd = 0;
    let previousBatchPublished = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let stalled: Error | undefined;
    let streaming = Promise.resolve();
    await withServer(
      (_req, res) => {
        requests += 1;
        startSse(res);
        res.once("close", () => closed.resolve());
        res.setTimeout(2_000, () => {
          stalled = new Error(
            `Whitespace fixture stalled: ${whitespaceSent} sent, ${whitespacePublished} published`,
          );
          res.destroy();
        });
        writeSse(
          res,
          makeCompletionsChunk({ role: "assistant", ...delta("Checking the status.") }),
        );
        streaming = (async () => {
          for (let index = 0; whitespaceSent < 20_000 && !res.destroyed; index += 1) {
            writeSse(res, makeCompletionsChunk(delta(index % 2 ? "    " : "\n")));
            whitespaceSent += index % 2 ? 4 : 1;
            if ((index + 1) % chunksPerBatch === 0) {
              if (whitespacePublished < previousBatchEnd) {
                await Promise.race([previousBatchPublished.promise, closed.promise]);
              }
              previousBatchEnd = whitespaceSent;
              previousBatchPublished = Promise.withResolvers<void>();
            }
          }
          if (!res.destroyed) {
            writeSse(res, makeCompletionsChunk({}, "stop"));
            res.end("data: [DONE]\n\n");
          }
        })();
      },
      async (baseUrl) => {
        const { run } = fixtures.captureToolLoop({
          tools: [],
          config: {
            model: makeCompletionsModel({ baseUrl, reasoning: true }),
            apiKey: "synthetic-test-key",
          },
          streamFn: createOpenAICompletionsTransportStreamFn(),
          onEvent(event) {
            if (event.type !== "message_update") {
              return;
            }
            const update = event.assistantMessageEvent;
            if (update.type === "text_delta" || update.type === "thinking_delta") {
              whitespacePublished += update.delta.length - update.delta.trimEnd().length;
              if (whitespacePublished >= previousBatchEnd) {
                previousBatchPublished.resolve();
              }
            }
          },
        });
        const messages = await run;
        await closed.promise;
        await streaming;
        if (stalled) {
          throw stalled;
        }
        expect(messages.at(-1)).toMatchObject({
          role: "assistant",
          stopReason: "error",
          errorCode: "openclaw_repetitive_output",
          content: [{ type: "text", text: "[Repetitive output stopped]" }],
        });
      },
    );
    expect(requests).toBe(1);
    expect(whitespacePublished).toBe(4_095);
    expect(whitespaceSent).toBeLessThan(8_000);
  });
});
