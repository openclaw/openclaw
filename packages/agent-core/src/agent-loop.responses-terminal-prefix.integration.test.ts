import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@openclaw/llm-core";
import { assert, expect, it, onTestFinished } from "vitest";
import { cleanupSessionResources } from "../../ai/src/session-resources.js";
import { createOpenAIResponsesTransportStreamFn } from "../../ai/src/transports/openai-responses-client.js";
import {
  createResponsesLoopbackServer,
  responsesLoopbackModel,
} from "../../ai/src/transports/openai-responses-loopback.test-support.js";
import {
  completedResponse,
  outputItem,
  userMessage,
  wireCall,
  wireMessage,
} from "../../ai/src/transports/openai-stream-cases.test-support.js";
import { captureToolLoop, makeTool } from "./agent-loop.test-support.js";

it("sends terminal reasoning before an already persisted async call on cold replay", async () => {
  const call = { ...wireCall("one", "lookup"), async: true, status: "completed" };
  const reasoning = {
    type: "reasoning",
    id: "rs_late",
    encrypted_content: "synthetic",
    summary: [],
  };
  const server = await createResponsesLoopbackServer((turn) =>
    turn === 1
      ? [outputItem("done", call, 0), completedResponse("resp_one", [reasoning, call])]
      : [completedResponse("resp_next", [wireMessage("msg_next", "ok")])],
  );
  onTestFinished(() => server.close());
  const dir = mkdtempSync(join(tmpdir(), "responses-cold-replay-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const transcript = join(dir, "messages.jsonl");
  const model = { ...responsesLoopbackModel, id: "gpt-6-astra" };
  const options = { apiKey: "synthetic", sessionId: "cold-replay", transport: "sse" as const };
  const stream = createOpenAIResponsesTransportStreamFn();
  const executed: string[] = [];
  const loop = captureToolLoop({
    config: { model, shouldStopAfterTurn: () => true },
    // The loop enables async tool admission when sessions_yield is available.
    tools: [makeTool("lookup", executed), makeTool("sessions_yield", executed)],
    streamFn: (activeModel, context, streamOptions) =>
      stream(activeModel, context, { ...streamOptions, ...options }),
    onMessage: (message) => {
      appendFileSync(transcript, JSON.stringify(message) + "\n");
    },
  });
  await loop.run;
  expect(executed).toEqual(["lookup"]);
  cleanupSessionResources();
  const messages: Message[] = readFileSync(transcript, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  const assistants = messages.filter((message) => message.role === "assistant");
  expect(assistants.map((message) => message.content.map((block) => block.type))).toEqual([
    ["toolCall"],
    ["thinking"],
  ]);
  expect(assistants.at(-1)).toMatchObject({ responseId: "resp_one" });
  expect(
    assistants.every(
      (message) =>
        !message.errorMessage && message.stopReason !== "error" && message.stopReason !== "aborted",
    ),
  ).toBe(true);
  const coldStream = await createOpenAIResponsesTransportStreamFn()(
    model,
    { messages: [...messages, userMessage("continue")] },
    options,
  );
  expect((await coldStream.result()).stopReason).toBe("stop");
  expect(server.requests).toHaveLength(2);
  const request = server.requests[1];
  assert(request);
  expect(request.previous_response_id).toBeUndefined();
  expect(request.input).toMatchObject([
    { type: "message", role: "user" },
    { type: "reasoning", encrypted_content: "synthetic" },
    { type: "function_call", call_id: "call_one" },
    { type: "function_call_output", call_id: "call_one", output: "lookup result" },
    { type: "message", role: "user" },
  ]);
});
