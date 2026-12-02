import type { isHiddenSubagentSession } from "../../agents/subagents/spawn/hidden-subagent-session.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

type HiddenSubagentEntry = NonNullable<Parameters<typeof isHiddenSubagentSession>[1]["entry"]>;

/**
 * Whether a turn of this session belongs to a hidden subagent: one in no conversation of its own,
 * whose replies go to its requester. Only `eventTurn` turns are checked.
 * Loaded lazily: subagent capabilities import the reply graph (runtime import cycle).
 */
export async function isHiddenSubagentTurn(
  eventTurn: boolean,
  sessionKey: string | undefined,
  cfg: OpenClawConfig | undefined,
  entry: HiddenSubagentEntry | undefined,
): Promise<boolean> {
  if (!eventTurn || sessionKey === undefined) {
    return false;
  }
  const module = await import("../../agents/subagents/spawn/hidden-subagent-session.js");
  return module.isHiddenSubagentSession(sessionKey, { cfg, entry });
}
