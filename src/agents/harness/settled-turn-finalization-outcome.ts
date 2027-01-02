import type { AgentHarnessSettledTurnFinalizationResult } from "./types.js";

export type PreparedSettledTurnFinalizationResult = AgentHarnessSettledTurnFinalizationResult &
  Required<Pick<AgentHarnessSettledTurnFinalizationResult, "preparedTerminalReply">>;

export class SilentSettledTurnFinalizationError extends Error {}

export class EmptySettledTurnFinalizationError extends Error {
  constructor(readonly result: PreparedSettledTurnFinalizationResult) {
    super("Settled-turn finalization completed without a visible answer");
    this.name = "EmptySettledTurnFinalizationError";
  }
}
