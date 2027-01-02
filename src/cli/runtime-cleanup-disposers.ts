import { AsyncLocalStorage } from "node:async_hooks";
import { raceWithTimeout } from "../../packages/retry/src/index.js";

const failureReporter = new AsyncLocalStorage<(name: string, error: unknown) => void>();
export function withCliDisposerFailures<T>(
  record: (name: string, error: unknown) => void,
  run: () => T,
): T {
  return failureReporter.run(record, run);
}

const DISPOSER_TIMEOUT_MS = 5_000;
const pendingDisposers = new Map<
  symbol,
  { name: string; operation: Promise<void>; deferred: boolean }
>();

export function getPendingCliDisposers(): string[] {
  return [...pendingDisposers.values()].map(({ name }) => name);
}

export async function waitForPendingCliDisposers(): Promise<void> {
  while (pendingDisposers.size > 0) {
    await Promise.allSettled([...pendingDisposers.values()].map(({ operation }) => operation));
  }
}

export async function runCliDisposerAfterPending(
  name: string,
  dispose: () => Promise<void>,
): Promise<void> {
  const pending = [...pendingDisposers.values()];
  if (pending.length === 0) {
    return runCliDisposer(name, dispose);
  }
  const token = Symbol(name);
  const predecessors = pending.filter(({ deferred }) => deferred).map((entry) => entry.operation);
  const operation = Promise.resolve().then(async () => {
    await Promise.allSettled(predecessors);
    for (;;) {
      const active = [...pendingDisposers.values()]
        .filter(({ deferred }) => !deferred)
        .map((entry) => entry.operation);
      if (active.length === 0) {
        break;
      }
      await Promise.allSettled(active);
    }
    pendingDisposers.delete(token);
    await runCliDisposer(name, dispose);
  });
  pendingDisposers.set(token, { name, operation, deferred: true });
  console.error(
    `CLI cleanup deferred: ${name} until pending disposers settle: ${pending.map((entry) => entry.name).join(", ")}`,
  );
}

export async function runCliDisposer(
  name: string,
  dispose: () => Promise<void>,
  runCleanup?: (dispose: () => Promise<void>) => Promise<void>,
  timeoutMs = DISPOSER_TIMEOUT_MS,
): Promise<void> {
  const token = Symbol(name);
  const operation = Promise.resolve()
    .then(() => (runCleanup ? runCleanup(dispose) : dispose()))
    .catch(async (error: unknown) => {
      failureReporter.getStore()?.(name, error);
      const { formatErrorMessage } = await import("../infra/errors.js");
      console.error(`CLI cleanup failed: ${name}: ${formatErrorMessage(error)}`);
    })
    .finally(() => pendingDisposers.delete(token));
  pendingDisposers.set(token, { name, operation, deferred: false });
  await raceWithTimeout(operation, timeoutMs, () => {
    console.error(`CLI cleanup timed out: ${name} after ${timeoutMs}ms`);
  });
}
