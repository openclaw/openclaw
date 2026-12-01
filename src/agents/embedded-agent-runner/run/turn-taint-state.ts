import type { OperationalRunInstanceRef } from "../../admitted-run-context.js";
import type {
  ToolOutcomeObservation,
  ToolOutcomeObserver,
} from "../../tool-outcome-observation.js";

export type AgentTurnTaintOwner = {
  observe: (observation: ToolOutcomeObservation, toolCallId?: string) => void;
  isTainted: () => boolean;
};

const runTurnTaintOwners = new WeakMap<OperationalRunInstanceRef, AgentTurnTaintOwner>();

/** Sticky current-turn taint shared by retries and runtime-specific tool owners. */
export function createAgentTurnTaintState(initiallyTainted = false) {
  let tainted = initiallyTainted;
  return {
    observe(observation: ToolOutcomeObservation): void {
      if (!observation.presentationOnly && observation.resultContentSource === "network") {
        tainted = true;
      }
    },
    isTainted: () => tainted,
  };
}

/** Shares sticky turn taint across CLI/loopback tool construction and outcome observers. */
export function bindRunTurnTaintOwner(
  runInstance: OperationalRunInstanceRef | undefined,
  options?: {
    isTurnTainted?: () => boolean;
    onToolOutcome?: ToolOutcomeObserver;
    allocateToolOutcomeOrdinal?: (toolCallId?: string) => number;
  },
): AgentTurnTaintOwner | undefined {
  if (!runInstance) {
    return undefined;
  }
  const existing = runTurnTaintOwners.get(runInstance);
  if (existing) {
    return existing;
  }
  const local = createAgentTurnTaintState(options?.isTurnTainted?.() === true);
  const forwardedCallIds = new Set<string>();
  const owner: AgentTurnTaintOwner = {
    observe: (observation, toolCallId) => {
      local.observe(observation);
      if (
        observation.presentationOnly ||
        observation.resultContentSource !== "network" ||
        !options?.onToolOutcome
      ) {
        return;
      }
      if (toolCallId) {
        if (forwardedCallIds.has(toolCallId)) {
          return;
        }
        if (forwardedCallIds.size < 256) {
          forwardedCallIds.add(toolCallId);
        }
      }
      const toolCallOrdinal =
        observation.toolCallOrdinal ?? options.allocateToolOutcomeOrdinal?.();
      options.onToolOutcome(
        toolCallOrdinal !== undefined && observation.toolCallOrdinal === undefined
          ? { ...observation, toolCallOrdinal }
          : observation,
      );
    },
    isTainted: () => local.isTainted() || options?.isTurnTainted?.() === true,
  };
  runTurnTaintOwners.set(runInstance, owner);
  return owner;
}

export function getRunTurnTaintOwner(
  runInstance: OperationalRunInstanceRef | undefined,
): AgentTurnTaintOwner | undefined {
  return runInstance ? runTurnTaintOwners.get(runInstance) : undefined;
}
