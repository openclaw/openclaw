import { AsyncLocalStorage } from "node:async_hooks";
import process from "node:process";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { createLazyRuntimeNamedExport } from "../shared/lazy-runtime.js";
import type { CliHarnessCleanup } from "./runtime-cleanup-scope.js";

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

function pauseNonTtyStdinForCliExit(): void {
  const stdin = process.stdin;
  if (stdin.isTTY) {
    return;
  }
  try {
    stdin.pause();
  } catch {}
}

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
  timeoutMs = resolveTimeoutMs("cli.runtime-cleanup.disposer", DISPOSER_TIMEOUT_MS),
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

export const prepareCliResourceCleanup = createLazyRuntimeNamedExport(
  () => import("./runtime-cleanup-resources.js"),
  "finalizeCliResources",
);

export async function closeCliResources(cleanup?: CliHarnessCleanup): Promise<void> {
  const runCleanup = cleanup?.pluginResources?.runCleanup;
  if (cleanup) {
    const scheduledWork = cleanup.scheduler.stop();
    await runCliDisposer("scheduled-work", () => scheduledWork, runCleanup);
    await scheduledWork;
    await cleanup.pluginResources?.settleWork();
    if (cleanup.releaseManagedProxy) {
      await runCliDisposer("managed-proxy", cleanup.releaseManagedProxy, runCleanup);
    }
  }
  const finalize = await prepareCliResourceCleanup();
  await finalize(cleanup);
}

export async function closeCliInvocationResources(
  cleanup: CliHarnessCleanup | undefined,
  closeRuntime: boolean,
): Promise<void> {
  const close = async () => {
    try {
      if (closeRuntime) {
        await closeCliResources(cleanup);
      }
    } finally {
      const resources = cleanup?.pluginResources;
      if (resources) {
        await runCliDisposer("plugin-registration-resources", () => resources.release());
      }
      pauseNonTtyStdinForCliExit();
    }
  };
  if (cleanup?.finishCommand) {
    // The command deadline must cover this owner join, including scheduled or registered work.
    cleanup.closeInvocation = async () => {
      try {
        await cleanup.pluginResources?.waitForRegistrations();
      } finally {
        await close();
      }
    };
  } else {
    await close();
  }
}

export async function parseCliCommandWithRegistrations(
  cleanup: CliHarnessCleanup | undefined,
  parse: () => Promise<unknown>,
): Promise<void> {
  const resources = cleanup?.pluginResources;
  await (resources ? resources.run(parse) : parse());
  // A deferred command joins these registrations under its cleanup deadline.
  if (!cleanup?.finishCommand) {
    await resources?.waitForRegistrations();
  }
}
