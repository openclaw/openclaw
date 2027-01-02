import type { ToolCall } from "./types.js";

export function replayName(name: unknown, tools?: Iterable<string | { name: string }>): string {
  const label = typeof name === "string" ? name : "";
  if (/^[\w:.-]{1,64}$/.test(label)) {
    return label;
  }
  for (const tool of tools ?? []) {
    try {
      if ((typeof tool === "string" ? tool : tool.name) === label) {
        return label;
      }
    } catch {}
  }
  const short = label.trim().slice(0, 64) || "unknown";
  return short.replace(/^[^a-z_]|[^\w-]/gi, "_");
}

const MAX_REPLAY_ARGUMENT_CHARS = 1_048_576;
const OMITTED_ARGUMENTS = {
  _openclaw_omitted_arguments:
    "[Saved tool arguments omitted because they exceed the replay size limit. " +
    "Use the paired tool result to determine what completed. Do not repeat completed actions.]",
};

function fitsReplayLimit(value: string): boolean {
  if (value.length <= MAX_REPLAY_ARGUMENT_CHARS) {
    return true;
  }
  let count = 0;
  for (const _ of value) {
    if (++count > MAX_REPLAY_ARGUMENT_CHARS) {
      return false;
    }
  }
  return true;
}

export function boundSerializedToolArgumentsForReplay(value: string): string {
  if (fitsReplayLimit(value)) {
    return value;
  }
  const parts: string[] = [];
  let start = 0;
  let inString = false;
  try {
    for (const match of value.matchAll(/\\[\s\S]|"/g)) {
      if (match[0] !== '"') {
        continue;
      }
      if (inString) {
        const literal = value.slice(start - 1, match.index + 1);
        parts.push(literal.includes("\\") ? JSON.stringify(JSON.parse(literal)) : literal);
      } else {
        parts.push(value.slice(start, match.index).replace(/[ \t\r\n]+/g, ""));
      }
      start = match.index + 1;
      inString = !inString;
    }
    parts.push(value.slice(start).replace(/[ \t\r\n]+/g, ""));
    const compact = parts.join("");
    if (!inString && fitsReplayLimit(compact)) {
      return compact;
    }
  } catch {}
  return JSON.stringify(OMITTED_ARGUMENTS);
}

export function boundToolCallArgumentsForReplay(block: ToolCall): ToolCall {
  if (fitsReplayLimit(JSON.stringify(block.arguments))) {
    return block;
  }
  const { argumentsSignature: _, ...call } = block;
  return { ...call, arguments: { ...OMITTED_ARGUMENTS } };
}
