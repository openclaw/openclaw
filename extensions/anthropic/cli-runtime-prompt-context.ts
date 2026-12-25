import type { CliBackendExecuteContextV2 } from "openclaw/plugin-sdk/cli-backend";

const HOOK_CONTEXT_MAX_CHARS = 10_000;
export const PROMPT_CONTEXT_HOOK_IDS = Array.from({ length: 128 }, (_, slot) =>
  slot === 0 ? "UserPromptSubmit" : `UserPromptSubmit:${slot}`,
);

export function promptContextHookSlot(callbackId: unknown): number {
  return typeof callbackId === "string" ? PROMPT_CONTEXT_HOOK_IDS.indexOf(callbackId) : -1;
}

export function promptContextHookValue(
  promptContext: CliBackendExecuteContextV2["promptContext"],
  slot: number,
): string {
  const context = [promptContext?.prependContext, promptContext?.appendContext]
    .filter(Boolean)
    .join("\n\n");
  if (context.length <= HOOK_CONTEXT_MAX_CHARS) {
    return slot === 0 ? context : "";
  }
  const encoded = JSON.stringify(context).slice(1, -1).replaceAll("<", "\\u003c");
  for (let index = 0, start = 0; ; index++) {
    if (start === encoded.length) {
      return "";
    }
    const prefix = `OpenClaw private context segment ${index + 1} (JSON string; concatenate decoded segments in order without separators, preserving original instruction/data labels):\n`;
    const last = index === PROMPT_CONTEXT_HOOK_IDS.length - 1;
    let end = last
      ? encoded.length
      : Math.min(start + HOOK_CONTEXT_MAX_CHARS - prefix.length - 2, encoded.length);
    const escape = encoded.lastIndexOf("\\", end - 1);
    if (escape >= start && escape >= end - 5) {
      let first = escape;
      while (first > start && encoded[first - 1] === "\\") {
        first--;
      }
      if (
        (escape - first) % 2 === 0 &&
        (escape === end - 1 || (encoded[escape + 1] === "u" && escape + 6 > end))
      ) {
        end = escape;
      }
    }
    const code = encoded.charCodeAt(end - 1);
    if (end < encoded.length && code >= 0xd800 && code <= 0xdbff) {
      end--;
    }
    if (index === slot) {
      return `${prefix}"${encoded.slice(start, end)}"`;
    }
    start = end;
  }
}
