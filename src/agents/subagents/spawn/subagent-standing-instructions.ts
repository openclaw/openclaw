import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isSubagentSessionKey } from "../../../routing/session-key.js";
import { joinPresentTextSegments } from "../../../shared/text/join-segments.js";
import {
  splitExtraSystemPrompt,
  type RuntimeContextFragment,
} from "../../internal-runtime-context.js";
import { buildSubagentStandingInstructions } from "./subagent-system-prompt.js";

/**
 * A subagent's standing policy, rebuilt from its session record on every turn. A spawn task, a
 * parent's message and a background completion all wake the same child, so the policy must not
 * depend on which of them did.
 */
export async function resolveSubagentStandingInstructions(params: {
  sessionKey?: string;
  agentId: string;
  config?: OpenClawConfig;
  spawnDepth?: number;
  cleanupBundleMcpOnRunEnd?: boolean;
}): Promise<string | undefined> {
  const sessionKey = params.sessionKey;
  if (!sessionKey || !isSubagentSessionKey(sessionKey)) {
    return undefined;
  }
  const [{ getSubagentDepthFromSessionStoreInWorker }, { getLatestSubagentRunByChildSessionKey }] =
    await Promise.all([
      import("./subagent-depth.js"),
      import("../registry/subagent-registry-read.js"),
    ]);
  const [childDepth, recordedRun] = await Promise.all([
    params.spawnDepth ??
      getSubagentDepthFromSessionStoreInWorker(sessionKey, {
        cfg: params.config,
        agentId: params.agentId,
      }),
    getLatestSubagentRunByChildSessionKey(sessionKey, params.agentId),
  ]);
  // Ordinary launches precede registry registration; their cleanup flag carries
  // the producer's mode until the retained child record is available.
  return buildSubagentStandingInstructions({
    childDepth,
    maxSpawnDepth: params.config?.agents?.defaults?.subagents?.maxSpawnDepth,
    spawnMode:
      recordedRun?.spawnMode ?? (params.cleanupBundleMcpOnRunEnd === false ? "session" : "run"),
  });
}

/**
 * Splits a turn's extra prompt into its session part, led by any standing policy (the spawn
 * envelope's own copy dropped), and the producer-marked turn part as a turn instruction.
 */
export function splitSessionExtraSystemPrompt(params: {
  extraSystemPrompt?: string;
  extraSystemPromptTurnContext?: { start: number; text: string };
  standingInstructions?: string;
}): { persistent?: string; turnInstructions: RuntimeContextFragment[] } {
  const split = splitExtraSystemPrompt(params);
  const standing = params.standingInstructions;
  const persistent =
    standing &&
    (split.persistent === standing || split.persistent?.startsWith(`${standing}\n\n`))
      ? split.persistent.slice(standing.length).trimStart()
      : split.persistent;
  return {
    persistent: joinPresentTextSegments([standing, persistent]),
    turnInstructions: split.turn
      ? [
          {
            kind: "runtime-instruction",
            text: `Current turn instructions (apply only to this turn):\n\n${split.turn}`,
          },
        ]
      : [],
  };
}
