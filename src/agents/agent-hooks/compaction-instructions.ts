import { truncateCodePoints } from "@openclaw/normalization-core/code-points";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { wrapPromptDataBlock } from "../sanitize-for-prompt.js";

const MAX_FOCUS_LENGTH = 800;

/**
 * Instructions for the host's core summary. Hooks keep the original input; only this path bounds
 * raw focus before escaping, and both summaries and any retry share the prepared text.
 */
export function buildCoreCompactionInstructions(
  customInstructions: string | undefined,
  latestUnresolvedUserRequest: string | undefined,
): string | undefined {
  const focus = normalizeOptionalString(customInstructions);
  const focusInstructions = focus
    ? wrapPromptDataBlock({
        label: "Compaction focus",
        text: truncateCodePoints(focus, MAX_FOCUS_LENGTH),
      })
    : "";
  const unresolvedRequestInstructions = latestUnresolvedUserRequest
    ? [
        "The run owner will resume this request after compaction. Preserve it as current work.",
        wrapPromptDataBlock({
          label: "Latest unresolved user request",
          text: latestUnresolvedUserRequest,
        }),
      ].join("\n")
    : "";
  return (
    [focusInstructions, unresolvedRequestInstructions].filter(Boolean).join("\n\n") || undefined
  );
}
