import type { AcpPendingPrompt } from "./translator.prompt-state.js";
import type { GatewayChatContentBlock } from "./translator.replay.js";

export function resolvePromptSnapshotChunk(
  content: GatewayChatContentBlock[] | undefined,
  type: "text" | "thinking",
  pending: Pick<AcpPendingPrompt, "sentText" | "sentThought" | "textLengthBeforeTool">,
  final: boolean,
): { fullText: string; suffix: string } | undefined {
  const fullText = content
    ?.filter((block) => block?.type === type)
    .map((block) => block[type] ?? "")
    .join("\n")
    .trimEnd();
  if (!fullText) {
    return undefined;
  }
  let sent = (type === "text" ? pending.sentText : pending.sentThought) ?? "";
  const boundary = final && type === "text" ? pending.textLengthBeforeTool : undefined;
  if (boundary !== undefined && boundary <= sent.length && !fullText.startsWith(sent)) {
    // An answer-only native final omits earlier tool narration and its paragraph separator.
    sent = sent.slice(boundary).replace(/^\n{1,2}/u, "");
  }
  return fullText.length > sent.length && fullText.startsWith(sent)
    ? { fullText, suffix: fullText.slice(sent.length) }
    : undefined;
}
