import { recordModelFallbackStop } from "../agents/model-fallback-stop.js";

export class WorkerNodeLostError extends Error {
  readonly code = "node-lost";
  canContinue = false;

  constructor(options?: ErrorOptions) {
    super(
      "The node disconnected before the turn finished. Tool effects may be unknown; verify state before retrying.",
      options,
    );
    this.name = "WorkerNodeLostError";
    recordModelFallbackStop(this);
  }
}
