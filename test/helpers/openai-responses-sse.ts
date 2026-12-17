import type { ServerResponse } from "node:http";

export function writeOpenAiResponsesSse(
  response: ServerResponse,
  events: readonly Record<string, unknown>[],
): void {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  response.end(
    `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
  );
}

export function writeOpenAiResponsesText(
  response: ServerResponse,
  params: {
    text: string;
    messageId: string;
    responseId: string;
    usage?: { input_tokens: number; output_tokens: number; total_tokens: number };
  },
): void {
  const { text } = params;
  const message = {
    type: "message",
    id: params.messageId,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const events = [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...message, status: "in_progress", content: [] },
    },
    {
      type: "response.output_text.delta",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    {
      type: "response.output_text.done",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      text,
    },
    { type: "response.output_item.done", output_index: 0, item: message },
    {
      type: "response.completed",
      response: {
        id: params.responseId,
        status: "completed",
        output: [message],
        usage: params.usage ?? { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];
  writeOpenAiResponsesSse(response, events);
}

export function writeOpenAiResponsesToolCall(
  response: ServerResponse,
  params: {
    name: string;
    arguments?: string | Record<string, unknown>;
    itemId: string;
    callId: string;
    responseId: string;
    status?: "completed";
    emitAdded?: boolean;
    emitArgumentsDelta?: boolean;
    emitArgumentsDone?: boolean;
    usage?: { input_tokens: number; output_tokens: number; total_tokens: number };
  },
): void {
  const serializedArgs =
    params.arguments === undefined
      ? "{}"
      : typeof params.arguments === "string"
        ? params.arguments
        : JSON.stringify(params.arguments);
  const item = {
    type: "function_call",
    id: params.itemId,
    call_id: params.callId,
    name: params.name,
    arguments: serializedArgs,
    ...(params.status ? { status: params.status } : {}),
  };
  const events: Record<string, unknown>[] = [];
  if (params.emitAdded ?? true) {
    events.push({
      type: "response.output_item.added",
      output_index: 0,
      item: {
        ...item,
        arguments: "",
        ...(params.status ? { status: "in_progress" } : {}),
      },
    });
  }
  if (params.emitArgumentsDelta ?? true) {
    events.push({
      type: "response.function_call_arguments.delta",
      item_id: item.id,
      output_index: 0,
      delta: item.arguments,
    });
  }
  if (params.emitArgumentsDone ?? false) {
    events.push({
      type: "response.function_call_arguments.done",
      item_id: item.id,
      output_index: 0,
      arguments: item.arguments,
    });
  }
  events.push(
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: params.responseId,
        status: "completed",
        output: [item],
        usage: params.usage ?? { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  );
  writeOpenAiResponsesSse(response, events);
}

export function isCompletionCheckRequest(body: string): boolean {
  const parsed: unknown = JSON.parse(body);
  const input =
    parsed && typeof parsed === "object" && "input" in parsed && Array.isArray(parsed.input)
      ? (parsed.input as unknown[])
      : [];
  return JSON.stringify(input.at(-1)).includes("saved plan still has unfinished steps");
}
