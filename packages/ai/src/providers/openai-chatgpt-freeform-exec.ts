import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  CustomTool,
  ResponseInput,
  ResponseInputItem,
} from "openai/resources/responses/responses.js";
import type { RequestBody } from "./openai-chatgpt-responses-websocket-state.js";

// ChatGPT models stream Code Mode source more reliably as raw text than as a JSON
// string argument; JSON `exec` arguments can degenerate into whitespace runaways.
// The canonical tool call stays `{ code, title?, awaitResults? }`; only the wire
// shape on this route changes, so transcripts and other providers are unaffected.
const EXEC_TOOL_NAME = "exec";
const PRAGMA_PREFIX = "// @exec: ";
const PRAGMA_LINE = /^[ \t]*\/\/ @exec:([^\r\n]*)\r?\n/;
// Same grammar Codex sends for its Code Mode `exec`: optional pragma line, then source.
const EXEC_GRAMMAR = String.raw`
start: pragma_source | plain_source
pragma_source: PRAGMA_LINE NEWLINE SOURCE
plain_source: SOURCE

PRAGMA_LINE: /[ \t]*\/\/ @exec:[^\r\n]*/
NEWLINE: /\r?\n/
SOURCE: /[\s\S]+/
`;
const FREEFORM_DESCRIPTION_SUFFIX = [
  "",
  "Send raw JavaScript source as the tool input, not JSON, a quoted string, or a markdown code fence.",
  `To set the optional title or awaitResults, start the input with one pragma line, for example \`${PRAGMA_PREFIX}{"title": "Load orders", "awaitResults": true}\`, followed by the source on the next line.`,
].join("\n");

type ExecArguments = { code: string; title?: string; awaitResults?: boolean };

function readSchemaProperties(parameters: unknown): Record<string, unknown> | undefined {
  return isRecord(parameters) && isRecord(parameters.properties)
    ? parameters.properties
    : undefined;
}

/** True for the Code Mode `exec` tool, whose JSON input is `{ code, title?, awaitResults? }`. */
function isCodeModeExecTool(tool: unknown): tool is { name: string; description?: string } {
  if (!isRecord(tool) || tool.type !== "function" || tool.name !== EXEC_TOOL_NAME) {
    return false;
  }
  const properties = readSchemaProperties(tool.parameters);
  return isRecord(properties?.code) && properties.code.type === "string";
}

/** Raw tool input for canonical exec arguments; title and awaitResults ride in the pragma. */
function encodeFreeformExecInput(argumentsJson: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.code !== "string") {
    return undefined;
  }
  const pragma: Record<string, unknown> = {};
  if (typeof parsed.title === "string") {
    pragma.title = parsed.title;
  }
  if (typeof parsed.awaitResults === "boolean") {
    pragma.awaitResults = parsed.awaitResults;
  }
  return Object.keys(pragma).length > 0
    ? `${PRAGMA_PREFIX}${JSON.stringify(pragma)}\n${parsed.code}`
    : parsed.code;
}

/**
 * Canonical exec arguments for raw tool input. A pragma that is not a JSON object
 * stays in the source: it is a JavaScript comment, so the program still runs.
 */
function decodeFreeformExecInput(input: string): ExecArguments {
  const match = PRAGMA_LINE.exec(input);
  if (!match) {
    return { code: input };
  }
  let pragma: unknown;
  try {
    pragma = JSON.parse(match[1] ?? "");
  } catch {
    return { code: input };
  }
  if (!isRecord(pragma)) {
    return { code: input };
  }
  const args: ExecArguments = { code: input.slice(match[0].length) };
  if (typeof pragma.title === "string") {
    args.title = pragma.title;
  }
  if (typeof pragma.awaitResults === "boolean") {
    args.awaitResults = pragma.awaitResults;
  }
  return args;
}

// Canonical tool-call ids pair `call_id|item_id`, and OpenAI Responses history expects `fc_` item ids.
// Present freeform items with an `fc_` id so replayed history is not reshaped between requests.
const FUNCTION_ITEM_ID_PREFIX = "fc_";
function toFunctionItemId(id: unknown): unknown {
  return typeof id === "string" && !id.startsWith(FUNCTION_ITEM_ID_PREFIX)
    ? `${FUNCTION_ITEM_ID_PREFIX}${id}`
    : id;
}
function toCustomItemId(id: string): string {
  return id.startsWith(`${FUNCTION_ITEM_ID_PREFIX}ctc_`)
    ? id.slice(FUNCTION_ITEM_ID_PREFIX.length)
    : id;
}

function toCustomExecCall(item: Record<string, unknown>): ResponseInputItem | undefined {
  const input =
    typeof item.arguments === "string" ? encodeFreeformExecInput(item.arguments) : undefined;
  if (input === undefined || typeof item.call_id !== "string") {
    return undefined;
  }
  return {
    type: "custom_tool_call",
    call_id: item.call_id,
    name: EXEC_TOOL_NAME,
    input,
    ...(typeof item.id === "string" ? { id: toCustomItemId(item.id) } : {}),
  };
}

/** Rewrites exec calls and their outputs in replayed input items to the freeform shape. */
export function toFreeformExecInput(input: ResponseInput): ResponseInput {
  const freeformCallIds = new Set<string>();
  const items = input.map((item) => {
    if (isRecord(item) && item.type === "function_call" && item.name === EXEC_TOOL_NAME) {
      const converted = toCustomExecCall(item);
      if (converted && typeof item.call_id === "string") {
        freeformCallIds.add(item.call_id);
        return converted;
      }
    }
    return item;
  });
  for (const [index, item] of items.entries()) {
    if (
      isRecord(item) &&
      item.type === "function_call_output" &&
      typeof item.call_id === "string" &&
      freeformCallIds.has(item.call_id)
    ) {
      const output = Object.assign({}, item, { type: "custom_tool_call_output" });
      // SAFETY: a function_call_output with the custom type is the documented custom_tool_call_output item shape.
      items[index] = output as ResponseInputItem;
    }
  }
  return items;
}

/** Whether a request body already sends Code Mode exec as a freeform tool. */
export function usesFreeformExec(body: RequestBody): boolean {
  return (body.tools ?? []).some(
    (tool) => isRecord(tool) && tool.type === "custom" && tool.name === EXEC_TOOL_NAME,
  );
}

/** Sends Code Mode exec as a freeform grammar tool; returns the body unchanged without one. */
export function toFreeformExecRequestBody(body: RequestBody): RequestBody {
  const tools = body.tools;
  if (!tools?.some(isCodeModeExecTool)) {
    return body;
  }
  return {
    ...body,
    tools: tools.map((tool): (typeof tools)[number] => {
      if (!isCodeModeExecTool(tool)) {
        return tool;
      }
      const custom: CustomTool = {
        type: "custom",
        name: EXEC_TOOL_NAME,
        description: `${tool.description ?? ""}${FREEFORM_DESCRIPTION_SUFFIX}`,
        format: { type: "grammar", syntax: "lark", definition: EXEC_GRAMMAR },
      };
      return custom;
    }),
    ...(body.input ? { input: toFreeformExecInput(body.input) } : {}),
  };
}

type FreeformCallState = { input: string; streamedPrefix: boolean };

function toFunctionCallItem(item: Record<string, unknown>, argumentsJson: string) {
  const { input: _input, ...rest } = item;
  return {
    ...rest,
    id: toFunctionItemId(item.id),
    type: "function_call",
    arguments: argumentsJson,
  };
}

function finalArguments(input: string): string {
  return JSON.stringify(decodeFreeformExecInput(input));
}

/**
 * Presents freeform exec stream events as function-call events, so the shared
 * Responses stream consumer, argument previews and whitespace guard handle them unchanged.
 * Argument deltas stream as an open JSON `code` string; the done events carry the
 * decoded `{ code, title?, awaitResults? }`.
 */
export async function* fromFreeformExecEvents<T>(events: AsyncIterable<T>): AsyncGenerator<T> {
  const calls = new Map<string, FreeformCallState>();
  const isExecCall = (item: unknown): item is Record<string, unknown> =>
    isRecord(item) && item.type === "custom_tool_call" && item.name === EXEC_TOOL_NAME;
  const mapOutput = (output: unknown) =>
    Array.isArray(output)
      ? output.map((item) =>
          isExecCall(item)
            ? toFunctionCallItem(
                item,
                finalArguments(typeof item.input === "string" ? item.input : ""),
              )
            : item,
        )
      : output;
  for await (const event of events) {
    if (!isRecord(event) || typeof event.type !== "string") {
      yield event;
      continue;
    }
    if (event.type === "response.output_item.added" && isExecCall(event.item)) {
      if (typeof event.item.id === "string") {
        calls.set(event.item.id, { input: "", streamedPrefix: false });
      }
      // SAFETY: same Responses event/item shape; only the type and argument fields change, and the stream consumer validates events at runtime.
      yield { ...event, item: toFunctionCallItem(event.item, "") } as T;
    } else if (
      event.type === "response.custom_tool_call_input.delta" &&
      typeof event.item_id === "string" &&
      calls.has(event.item_id) &&
      typeof event.delta === "string"
    ) {
      const call = calls.get(event.item_id);
      if (!call) {
        yield event;
        continue;
      }
      call.input += event.delta;
      // JSON-escape the raw chunk without its quotes; spaces stay spaces for the guard.
      const escaped = JSON.stringify(event.delta).slice(1, -1);
      const delta = call.streamedPrefix ? escaped : `{"code":"${escaped}`;
      call.streamedPrefix = true;
      // SAFETY: same Responses event/item shape; only the type and argument fields change, and the stream consumer validates events at runtime.
      yield {
        ...event,
        item_id: toFunctionItemId(event.item_id),
        type: "response.function_call_arguments.delta",
        delta,
      } as T;
    } else if (
      event.type === "response.custom_tool_call_input.done" &&
      typeof event.item_id === "string" &&
      calls.has(event.item_id)
    ) {
      const input =
        typeof event.input === "string" ? event.input : (calls.get(event.item_id)?.input ?? "");
      const { input: _input, ...rest } = event;
      const done = {
        ...rest,
        item_id: toFunctionItemId(event.item_id),
        type: "response.function_call_arguments.done",
        arguments: finalArguments(input),
      };
      // SAFETY: same Responses event/item shape; only the type and argument fields change, and the stream consumer validates events at runtime.
      yield done as T;
    } else if (event.type === "response.output_item.done" && isExecCall(event.item)) {
      const input = typeof event.item.input === "string" ? event.item.input : "";
      if (typeof event.item.id === "string") {
        calls.delete(event.item.id);
      }
      // SAFETY: same Responses event/item shape; only the type and argument fields change, and the stream consumer validates events at runtime.
      yield { ...event, item: toFunctionCallItem(event.item, finalArguments(input)) } as T;
    } else if (isRecord(event.response) && Array.isArray(event.response.output)) {
      const terminal = {
        ...event,
        response: { ...event.response, output: mapOutput(event.response.output) },
      };
      // SAFETY: same Responses event/item shape; only the type and argument fields change, and the stream consumer validates events at runtime.
      yield terminal as T;
    } else {
      yield event;
    }
  }
}
