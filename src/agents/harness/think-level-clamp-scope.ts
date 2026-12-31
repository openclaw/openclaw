import { AsyncContext } from "../../shared/async-context.js";

const thinkLevelClampStorage = new AsyncContext<boolean>(
  Symbol.for("openclaw.harnessThinkLevelClampAllowed"),
);

export function runWithAgentHarnessThinkLevelClamp<T>(allowed: boolean, run: () => T): T {
  return thinkLevelClampStorage.run(allowed, run);
}

export function isAgentHarnessThinkLevelClampAllowed(): boolean {
  return thinkLevelClampStorage.getStore() === true;
}
