import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isSubagentSessionKey } from "../../../routing/session-key.js";
import { joinPresentTextSegments } from "../../../shared/text/join-segments.js";
import { buildSubagentStandingInstructions } from "./subagent-system-prompt.js";

export async function withSubagentStandingInstructions(params: {
  sessionKey?: string;
  agentId?: string;
  config?: OpenClawConfig;
  spawnDepth?: number;
  persistent?: string;
  launchRemainder?: (persistent: string | undefined, standing: string) => string | undefined;
}): Promise<string | undefined> {
  const { sessionKey, persistent } = params;
  if (!sessionKey || !isSubagentSessionKey(sessionKey)) {
    return persistent;
  }
  const { getSubagentDepthFromSessionStoreInWorker } = await import("./subagent-depth.js");
  const instructions = buildSubagentStandingInstructions({
    childDepth:
      params.spawnDepth ??
      (await getSubagentDepthFromSessionStoreInWorker(sessionKey, {
        cfg: params.config,
        agentId: params.agentId,
      })),
    maxSpawnDepth: params.config?.agents?.defaults?.subagents?.maxSpawnDepth,
  }).trimEnd();
  const supplied =
    persistent?.trimEnd() === instructions || persistent?.startsWith(`${instructions}\n\n`);
  const remainder = !supplied
    ? persistent
    : params.launchRemainder
      ? params.launchRemainder(persistent, instructions)
      : persistent?.slice(instructions.length).trim();
  return joinPresentTextSegments([instructions, remainder]);
}
