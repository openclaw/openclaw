import {
  attachInternalToolResultProvenance,
  getInternalToolResultProvenance,
} from "../../packages/agent-core/src/internal-hooks.js";

const checkpoints = new WeakMap<object, { callId: string; process: string }>();

export function bindFileCheckpoint<T extends object>(
  result: T,
  callId: string,
  process: string | undefined,
): T {
  if (!process) {
    return result;
  }
  const token = getInternalToolResultProvenance(result) ?? {};
  checkpoints.set(token, { callId, process });
  return attachInternalToolResultProvenance(result, token);
}

export function readFileCheckpoint(
  result: unknown,
  callId: string | undefined,
): string | undefined {
  const token =
    typeof result === "object" && result !== null && getInternalToolResultProvenance(result);
  const receipt = token && checkpoints.get(token);
  return receipt && receipt.callId === callId ? receipt.process : undefined;
}
