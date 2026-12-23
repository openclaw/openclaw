import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { buildSessionContext } from "../../../packages/agent-core/src/harness/session/session.js";
import { estimateToolResultTextChars } from "../embedded-agent-runner/tool-result-text-budget.js";
import { isOpenClawRuntimeContextCustomMessage } from "../internal-runtime-context.js";
import { wrapUntrustedPromptDataBlock } from "../sanitize-for-prompt.js";
const MAX_CLI_DURABLE_CONTEXT_CHARS = 2_000;
const CLI_DURABLE_CONTEXT_OMISSION = "[Session notes truncated; earlier notes may be omitted.]";
// Newest exchanges win; older ones stay readable through the session's own history.
export function coerceHistoryText(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((block) => {
      if (!block || typeof block !== "object") {
        return [];
      }
      // SAFETY: The object check permits an optional property read; text stays unknown until checked below.
      const text = (block as { text?: unknown }).text;
      return typeof text === "string" && text.trim().length > 0 ? [text.trim()] : [];
    })
    .join("\n")
    .trim();
}

export function renderCliDurableContext(
  messages: ReturnType<typeof buildSessionContext>["messages"],
) {
  const notes = messages.flatMap((message) => {
    if (
      message.role !== "custom" ||
      message.excludeFromContext === true ||
      isOpenClawRuntimeContextCustomMessage(message)
    ) {
      return [];
    }
    const text = coerceHistoryText(message.content);
    return text ? [text] : [];
  });
  const render = (selected: string[], omitted: boolean) =>
    wrapUntrustedPromptDataBlock({
      label: "Saved session notes (historical reference; may repeat)",
      text: [...selected, ...(omitted ? [CLI_DURABLE_CONTEXT_OMISSION] : [])].join("\n\n"),
    });
  const selected: string[] = [];
  for (let index = notes.length - 1; index >= 0; index--) {
    const note = notes[index]!;
    const candidate = render([note, ...selected], index > 0);
    if (estimateToolResultTextChars(candidate) <= MAX_CLI_DURABLE_CONTEXT_CHARS) {
      selected.unshift(note);
      continue;
    }
    if (selected.length > 0) {
      return render(selected, true);
    }
    // Escaping changes costs; search Unicode-safe prefixes under the rendered cap.
    let low = 0;
    let high = note.length;
    let rendered = render([], true);
    while (low <= high) {
      const midpoint = Math.floor((low + high) / 2);
      const prefix = render([sliceUtf16Safe(note, 0, midpoint)], true);
      if (estimateToolResultTextChars(prefix) <= MAX_CLI_DURABLE_CONTEXT_CHARS) {
        rendered = prefix;
        low = midpoint + 1;
      } else {
        high = midpoint - 1;
      }
    }
    return rendered;
  }
  return selected.length > 0 ? render(selected, false) : undefined;
}
