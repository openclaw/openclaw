import process from "node:process";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { createLazyRuntimeNamedExport } from "../shared/lazy-runtime.js";
import type { CliHarnessCleanup } from "./runtime-cleanup-scope.js";

// Match Gateway's harness/MCP shutdown grace; local-provider TERM/KILL already
// consumes at most two 2-second waits. Keep command teardown bounded independently.
const DISPOSER_TIMEOUT_MS = 5_000;
const pendingDisposers = new Map<
  symbol,
  { name: string; operation: Promise<void>; deferred: boolean }
>();

export function pauseNonTtyStdinForCliExit(): void {
  const stdin = process.stdin;
  if (stdin.isTTY) {
    return;
  }
  try {
    stdin.pause();
  } catch {
    // Best-effort cleanup for command paths that only inspected stdin.
  }
}

export function getPendingCliDisposers(): string[] {
  return [...pendingDisposers.values()].map(({ name }) => name);
}

/** Automatic process exit must join cleanup that outlived its reporting grace. */
export async function waitForPendingCliDisposers(): Promise<void> {
  while (pendingDisposers.size > 0) {
    await Promise.allSettled([...pendingDisposers.values()].map(({ operation }) => operation));
  }
}

/** Preserve resources for overdue cleanup without making the command wait again. */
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
    // Later deferred drains must not become mutual dependencies. Ordinary disposal can
    // admit cleanup tails after its reporting deadline, so reselect those until idle.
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
      const { formatErrorMessage } = await import("../infra/errors.js");
      // Observe failures even after the reporting deadline, without blocking later teardown.
      console.error(`CLI cleanup failed: ${name}: ${formatErrorMessage(error)}`);
    })
    .finally(() => pendingDisposers.delete(token));
  pendingDisposers.set(token, { name, operation, deferred: false });
  await raceWithTimeout(operation, timeoutMs, () => {
    console.error(`CLI cleanup timed out: ${name} after ${timeoutMs}ms`);
  });
}

// Bind the executable's cleanup edges before dispatch; a package swap can remove them.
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
