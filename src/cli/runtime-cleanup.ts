import process from "node:process";
import { createLazyRuntimeNamedExport } from "../shared/lazy-runtime.js";
import { runCliDisposer } from "./runtime-cleanup-disposers.js";
import type { CliHarnessCleanup } from "./runtime-cleanup-scope.js";

export {
  getPendingCliDisposers,
  runCliDisposer,
  runCliDisposerAfterPending,
  waitForPendingCliDisposers,
  withCliDisposerFailures,
} from "./runtime-cleanup-disposers.js";

function pauseNonTtyStdinForCliExit(): void {
  const stdin = process.stdin;
  if (stdin.isTTY) {
    return;
  }
  try {
    stdin.pause();
  } catch {}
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
