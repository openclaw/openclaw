import { getInternalToolResultContentSource } from "../../../../packages/agent-core/src/internal-hooks.js";
import { getAgentToolExecutionContext } from "../../../../packages/agent-core/src/tool-execution-context.js";
import { messageTaintsTurn } from "../../../../packages/agent-core/src/turn-taint.js";
import { hasNetworkChildResult } from "../../../sessions/session-controller.child-result.js";
import type { ReplyOperation } from "../../../sessions/session-controller.contracts.js";
import type { OperationalRunInstanceRef } from "../../admitted-run-context.js";
import type { ToolOutcomeObservation } from "../../tool-outcome-observation.js";

type AgentTurnTaintOwner = {
  observe: (observation: ToolOutcomeObservation) => void;
  isTainted: () => boolean;
};

const runTurnTaintOwners = new WeakMap<OperationalRunInstanceRef, AgentTurnTaintOwner>();

/** Sticky current-turn taint shared by retries and runtime-specific tool owners. */
export function createAgentTurnTaintState(initiallyTainted = false, operation?: ReplyOperation) {
  let tainted = initiallyTainted;
  return {
    observe: (observation: ToolOutcomeObservation): void => {
      if (
        !observation.presentationOnly &&
        (observation.resultContentSource || getInternalToolResultContentSource(observation))
      ) {
        tainted = true;
      }
    },
    isTainted: () => {
      const assistant = getAgentToolExecutionContext()?.assistantMessage;
      return (tainted ||=
        hasNetworkChildResult(operation) ||
        (assistant !== undefined && messageTaintsTurn(assistant)));
    },
  };
}

/** Shares one sticky turn taint between a CLI run's native tool events and its loopback tools. */
export function bindRunTurnTaintOwner(
  runInstance: OperationalRunInstanceRef | undefined,
): AgentTurnTaintOwner | undefined {
  if (!runInstance) {
    return undefined;
  }
  const existing = runTurnTaintOwners.get(runInstance);
  if (existing) {
    return existing;
  }
  const owner: AgentTurnTaintOwner = createAgentTurnTaintState();
  runTurnTaintOwners.set(runInstance, owner);
  return owner;
}

export function getRunTurnTaintOwner(
  runInstance: OperationalRunInstanceRef | undefined,
): AgentTurnTaintOwner | undefined {
  return runInstance ? runTurnTaintOwners.get(runInstance) : undefined;
}
