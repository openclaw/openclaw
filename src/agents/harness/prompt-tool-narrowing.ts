import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

type PromptToolNarrowingSettlement = (promptToolsAllow: string[] | undefined) => void;

const settlementStorage = resolveGlobalSingleton(
  Symbol.for("openclaw.harnessPromptToolNarrowingSettlement"),
  () => new AsyncLocalStorage<PromptToolNarrowingSettlement>(),
);

export function runWithPromptToolNarrowingSettlement<T>(
  settle: PromptToolNarrowingSettlement,
  run: () => T,
): T {
  return settlementStorage.run(settle, run);
}

export function settlePromptToolNarrowing(promptToolsAllow: string[] | undefined): void {
  settlementStorage.getStore()?.(promptToolsAllow);
}
