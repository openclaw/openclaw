import type { ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { writeOpenAiResponsesToolCall } from "./openai-responses-sse.js";

function captureSseEvents(write: (response: ServerResponse) => void): unknown[] {
  let body = "";
  let statusCode: number | undefined;
  let headers: Record<string, string> | undefined;
  const response = {
    writeHead(code: number, nextHeaders: Record<string, string>) {
      statusCode = code;
      headers = nextHeaders;
    },
    end(chunk: string) {
      body = chunk;
    },
  } as unknown as ServerResponse;

  write(response);

  expect(statusCode).toBe(200);
  expect(headers).toEqual({
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  const frames = body
    .trim()
    .split("\n\n")
    .map((frame) => frame.replace(/^data: /u, ""));
  expect(frames.at(-1)).toBe("[DONE]");
  return frames.slice(0, -1).map((frame) => JSON.parse(frame) as unknown);
}

describe("writeOpenAiResponsesToolCall", () => {
  it("emits default added, delta, done, and completed function_call frames", () => {
    const events = captureSseEvents((response) =>
      writeOpenAiResponsesToolCall(response, {
        name: "probe",
        arguments: { ok: true },
        itemId: "fc_1",
        callId: "call_1",
        responseId: "resp_1",
      }),
    );
    const item = {
      type: "function_call",
      id: "fc_1",
      call_id: "call_1",
      name: "probe",
      arguments: '{"ok":true}',
    };
    expect(events).toEqual([
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_1",
        output_index: 0,
        delta: '{"ok":true}',
      },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          status: "completed",
          output: [item],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      },
    ]);
  });

  it("emits status transitions and arguments.done when requested", () => {
    const events = captureSseEvents((response) =>
      writeOpenAiResponsesToolCall(response, {
        name: "exec",
        arguments: { code: "return 42;" },
        itemId: "fc_exec",
        callId: "call_exec",
        responseId: "resp_exec",
        status: "completed",
        emitArgumentsDone: true,
      }),
    );
    const item = {
      type: "function_call",
      id: "fc_exec",
      call_id: "call_exec",
      name: "exec",
      arguments: '{"code":"return 42;"}',
      status: "completed",
    };
    expect(events).toEqual([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...item, arguments: "", status: "in_progress" },
      },
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_exec",
        output_index: 0,
        delta: item.arguments,
      },
      {
        type: "response.function_call_arguments.done",
        item_id: "fc_exec",
        output_index: 0,
        arguments: item.arguments,
      },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id: "resp_exec",
          status: "completed",
          output: [item],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      },
    ]);
  });

  it("supports omitting added and arguments.delta frames", () => {
    const events = captureSseEvents((response) =>
      writeOpenAiResponsesToolCall(response, {
        name: "sessions_spawn",
        arguments: { task: "run" },
        itemId: "fc_spawn",
        callId: "spawn",
        responseId: "resp_spawn",
        emitAdded: false,
        emitArgumentsDelta: false,
      }),
    );
    const item = {
      type: "function_call",
      id: "fc_spawn",
      call_id: "spawn",
      name: "sessions_spawn",
      arguments: '{"task":"run"}',
    };
    expect(events).toEqual([
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id: "resp_spawn",
          status: "completed",
          output: [item],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      },
    ]);
  });
});
