import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isSubagentSessionKey } from "../../../routing/session-key.js";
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
  spawnMode?: "run" | "session";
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
    params.spawnMode
      ? undefined
      : getLatestSubagentRunByChildSessionKey(sessionKey, params.agentId),
  ]);
  // The session records its mode at spawn. Children spawned before that fall back to the run
  // record, then to the launch's cleanup flag (ordinary launches precede registry registration).
  return buildSubagentStandingInstructions({
    childDepth,
    maxSpawnDepth: params.config?.agents?.defaults?.subagents?.maxSpawnDepth,
    spawnMode:
      params.spawnMode ??
      recordedRun?.spawnMode ??
      (params.cleanupBundleMcpOnRunEnd === false ? "session" : "run"),
  });
}

/**
 * Splits a turn's extra prompt into its session part and turn instructions. A subagent's session
 * part is only its standing policy: whatever else its waking turn brings (spawn-time profile,
 * output-schema and attachment notes, a producer's turn context) goes with that turn, so the
 * system prompt doesn't depend on which turn woke the child.
 */
export function splitSessionExtraSystemPrompt(params: {
  extraSystemPrompt?: string;
  extraSystemPromptTurnContext?: { start: number; text: string };
  standingInstructions?: string;
}): { persistent?: string; turnInstructions: RuntimeContextFragment[] } {
  const split = splitExtraSystemPrompt(params);
  const standing = params.standingInstructions;
  const launchNotes =
    standing && (split.persistent === standing || split.persistent?.startsWith(`${standing}\n\n`))
      ? split.persistent.slice(standing.length).trim()
      : split.persistent;
  const turnInstructions: RuntimeContextFragment[] = [];
  if (standing && launchNotes) {
    turnInstructions.push({
      kind: "runtime-instruction",
      text: `Additional subagent instructions:\n\n${launchNotes}`,
    });
  }
  if (split.turn) {
    turnInstructions.push({
      kind: "runtime-instruction",
      text: `Current turn instructions (apply only to this turn):\n\n${split.turn}`,
    });
  }
  return {
    persistent: standing ?? split.persistent,
    turnInstructions,
  };
}
