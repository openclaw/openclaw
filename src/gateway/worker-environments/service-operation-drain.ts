import { measureGatewayCloseStep } from "../restart-trace.js";
export function startWorkerOperationDrain(
  activeOperations: Set<Promise<unknown>>,
  reconciliation: Promise<unknown> | undefined,
) {
  const step = <T>(name: string, run: () => Promise<T> | T) =>
    measureGatewayCloseStep(`shutdown.worker-environments.${name}`, run);
  const drainAcceptedOperations = () =>
    step("accepted-operations", async () => {
      while (activeOperations.size > 0) {
        await Promise.allSettled(activeOperations);
      }
    });
  const operationsSettled = (async () => {
    await step("reconciliation", () => reconciliation?.catch(() => {}));
    await drainAcceptedOperations();
  })();
  return { operationsSettled, drainAcceptedOperations };
}
