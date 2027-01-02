import { AsyncContext } from "../../shared/async-context.js";

type ObserveUserInput = (input: readonly string[]) => void;

const userInput = new AsyncContext<ObserveUserInput>(
  Symbol.for("openclaw.agentHarnessUserInputContinuation"),
);

export function runWithAgentHarnessUserInputContinuation<T>(
  observe: ObserveUserInput,
  run: () => T,
): T {
  return userInput.run(observe, run);
}

export function reportAgentHarnessUnconsumedUserInput(input: readonly string[]): void {
  userInput.getStore()?.(input);
}
