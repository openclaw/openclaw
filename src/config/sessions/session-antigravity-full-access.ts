import {
  antigravityHostFullAccessReceipt,
  resolvePinnedAntigravityModel,
} from "./session-antigravity-full-access-write.js";
import type { InternalSessionEntry } from "./types.js";

const RUNTIME = "antigravity-native";

/** A saved mode describes policy; only the session writer's receipt records Antigravity opt-in. */
export function hasAntigravitySessionFullAccess(
  entry: InternalSessionEntry | undefined,
  attempt: {
    target: { sessionId: string; expectedLifecycleRevision?: string };
    provider: string;
    modelId: string;
  },
): boolean {
  return (
    entry !== undefined &&
    entry.sessionId === attempt.target.sessionId &&
    entry.lifecycleRevision === attempt.target.expectedLifecycleRevision &&
    entry.permissionMode === "full" &&
    !entry.incognito &&
    attempt.provider === RUNTIME &&
    resolvePinnedAntigravityModel(entry) === attempt.modelId &&
    entry.antigravityFullAccessModel === antigravityHostFullAccessReceipt(attempt.modelId)
  );
}
