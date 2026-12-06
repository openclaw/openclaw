import type { ReplyOperation, SessionControllerInput } from "./session-controller.contracts.js";

// A live handoff crosses module graphs, but never needs a process-wide registry or a stored field.
const networkChildResult = Symbol.for("openclaw.sessionController.networkChildResult");
type HandoffOwner = (SessionControllerInput | ReplyOperation) & { [networkChildResult]?: true };

export function markNetworkChildResult(owner: HandoffOwner): void {
  owner[networkChildResult] = true;
}

export function hasNetworkChildResult(owner: HandoffOwner | undefined): boolean {
  return owner?.[networkChildResult] === true;
}
