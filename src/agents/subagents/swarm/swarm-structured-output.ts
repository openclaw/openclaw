import type { SwarmStructuredOutputState } from "../registry/subagent-registry.types.js";

const structuredOutputs = new Map<string, SwarmStructuredOutputState>();

export function seedSwarmStructuredOutput(runId: string, state: SwarmStructuredOutputState): void {
  if (!structuredOutputs.has(runId)) {
    structuredOutputs.set(runId, state);
  }
}

export function setSwarmStructuredOutput(runId: string, state: SwarmStructuredOutputState): void {
  structuredOutputs.set(runId, state);
}

export function peekSwarmStructuredOutput(runId: string): SwarmStructuredOutputState | undefined {
  return structuredOutputs.get(runId);
}

export function consumeSwarmStructuredOutput(
  runId: string,
): SwarmStructuredOutputState | undefined {
  const state = peekSwarmStructuredOutput(runId);
  structuredOutputs.delete(runId);
  return state;
}
