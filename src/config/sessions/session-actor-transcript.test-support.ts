import type {
  SessionActorCommandContext,
  SessionActorPhaseInputs,
} from "./session-actor-contract.js";

type Turn = Extract<SessionActorPhaseInputs["appendToolResult"], { turn: unknown }>["turn"];

export function transcriptTurnCommand(
  scope: Pick<Turn, "agentId" | "sessionKey"> & { sessionId: string },
  commandId: string,
  messages: Turn["options"]["messages"],
): Pick<SessionActorCommandContext, "commandId" | "phaseId"> & { turn: Turn } {
  return {
    commandId,
    phaseId: "turn",
    turn: {
      agentId: scope.agentId,
      sessionKey: scope.sessionKey,
      options: { expectedSessionId: scope.sessionId, sessionFile: "synthetic.jsonl", messages },
    },
  };
}
