import type { SessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import { AsyncContext } from "../shared/async-context.js";

const forcedTerminalSettlement = new AsyncContext<{
  settle: () => Promise<void>;
  assertCurrent: SessionSourceAssertion;
}>(Symbol.for("openclaw.sessionPlacementForcedTerminalSettlement"));

export function withSessionPlacementForcedTerminalSettlement<T>(
  settle: () => Promise<void>,
  assertClaimCurrent: SessionSourceAssertion,
  task: () => T,
): T {
  return forcedTerminalSettlement.run({ settle, assertCurrent: assertClaimCurrent }, task);
}

export function resolveSessionPlacementForcedTerminalSettlement():
  | (() => Promise<void>)
  | undefined {
  return forcedTerminalSettlement.getStore()?.settle;
}

export function resolveSessionPlacementTurnSettlementAssertion():
  | SessionSourceAssertion
  | undefined {
  return forcedTerminalSettlement.getStore()?.assertCurrent;
}

export function withoutSessionPlacementForcedTerminalSettlement<T>(
  task: () => Promise<T>,
): Promise<T> {
  return forcedTerminalSettlement.exit(task);
}
