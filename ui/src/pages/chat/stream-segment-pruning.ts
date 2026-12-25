import { readAssistantStreamSegmentIdentity } from "@openclaw/gateway-client/browser";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ToolStreamState } from "./tool-stream-contract.ts";

export function prunePersistedAssistantStreamSegments(
  state: Pick<ToolStreamState, "chatStreamSegments">,
  message: unknown,
): void {
  const identity = readAssistantStreamSegmentIdentity(message);
  if (!identity) {
    return;
  }
  const segments = state.chatStreamSegments.filter((segment) => {
    const runId = normalizeOptionalString(segment.runId);
    const sameRun = !identity.runId || !runId || identity.runId === runId;
    return normalizeOptionalString(segment.itemId) !== identity.itemId || !sameRun;
  });
  if (segments.length !== state.chatStreamSegments.length) {
    state.chatStreamSegments = segments;
  }
}
