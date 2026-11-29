import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { truncateUtf16WithEllipsis } from "../../../shared/text-truncate.js";
import { hasPrivateRequesterInput } from "../registry/subagent-delivery-state.js";
import { SUBAGENT_ENDED_REASON_GATEWAY_RESTART } from "../registry/subagent-lifecycle-events.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import { resolveSubagentCompletionResultText } from "./subagent-completion-result.js";

const MAX_NOTICE_CHARS = 32_000;
const MAX_RESULT_CHARS = 2_000;
const TRUNCATED_RESULT = "\n[result truncated; see full-result recovery below]";
const RECOVERY =
  "Full-result recovery: use Gateway chat.history with the child's sessionKey and maxChars=500000; page with offset to locate this run's final message. Then use chat.message.get with its messageId and sessionId, and maxChars=8000000, for the retained full text. Existing session access and retention limits apply. sessions_history alone truncates text fields to 4,000 characters.";

/** Bound failure context without changing captured results or normal result delivery. */
export function buildSubagentCompletionFailureNotice(
  batch: readonly SubagentRunRecord[],
  kind: "failed" | "delayed",
): string {
  const sorted = batch.toSorted((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
  const only = sorted.length === 1 ? sorted[0] : undefined;
  const interrupted = sorted.some(
    (child) => child.endedReason === SUBAGENT_ENDED_REASON_GATEWAY_RESTART,
  );
  const endedAt = only?.execution.endedAt;
  const heading =
    kind === "delayed"
      ? "Automatic delivery of a child result timed out. The result is still saved and may still arrive automatically."
      : interrupted
        ? "The Gateway lost contact with one or more child workers. Their outcomes are unconfirmed. Details are below."
        : only
          ? `${truncateUtf16WithEllipsis(only.label?.trim() || "A child agent", 200)} finished${
              typeof endedAt === "number"
                ? ` on ${new Date(endedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`
                : ""
            }, but its result couldn't be added to this conversation automatically. Details are below.`
          : `${sorted.length} child agents finished, but their results couldn't be added to this conversation automatically. Details are below.`;
  const overflow = (count: number) =>
    `[${count} additional child results omitted; list the requester's children with the available session tools and read their history.]`;
  // Reserve framing, recovery guidance and the overflow count before allocating result heads.
  let remaining =
    MAX_NOTICE_CHARS - heading.length - RECOVERY.length - overflow(batch.length).length - 6;
  const perChild = Math.max(768, Math.floor(remaining / Math.max(1, sorted.length)));
  const sections: string[] = [];
  let truncated = false;
  for (const child of sorted) {
    const outcome = child.execution.outcome;
    const status =
      outcome?.status === "error"
        ? outcome.error === "Gateway stopped"
          ? "Interrupted by Gateway restart; not resumed."
          : outcome.error
        : outcome?.status;
    const identity = `Child session ${child.childSessionKey} (run ${child.runId})\n${child.label?.trim() || "A child agent"}: ${status ?? "unknown"}`;
    const header = truncateUtf16WithEllipsis(identity, 512);
    const captured = hasPrivateRequesterInput(child)
      ? ""
      : (resolveSubagentCompletionResultText(child) ?? "");
    const resultLimit = Math.min(MAX_RESULT_CHARS, perChild - header.length - 4);
    const result =
      captured.length > resultLimit
        ? `${truncateUtf16Safe(captured, resultLimit - TRUNCATED_RESULT.length)}${TRUNCATED_RESULT}`
        : captured;
    const section = captured ? `${header}\n\n${result}` : header;
    if (section.length + 2 > remaining) {
      break;
    }
    sections.push(section);
    remaining -= section.length + 2;
    truncated ||= result !== captured || header !== identity;
  }
  if (sections.length < sorted.length) {
    sections.push(overflow(sorted.length - sections.length));
    truncated = true;
  }
  return [heading, ...sections, ...(truncated ? [RECOVERY] : [])].join("\n\n");
}
