import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { settlesWithin } from "../shared/settle-within.js";

const PLUGIN_HOST_CLEANUP_TIMEOUT_MS = 5_000;

export class PluginHostCleanupTimeoutError extends Error {}

export async function withPluginHostCleanupTimeout<T>(
  hookId: string,
  cleanup: () => T | Promise<T>,
  timeoutMs = resolveTimeoutMs(
    "plugins.host-hook-cleanup.plugin-host-cleanup",
    PLUGIN_HOST_CLEANUP_TIMEOUT_MS,
  ),
): Promise<T> {
  const pending = trackAsyncWork(() => Promise.resolve().then(cleanup));
  if (!(await settlesWithin(pending, timeoutMs))) {
    throw new PluginHostCleanupTimeoutError(`plugin host cleanup timed out: ${hookId}`);
  }
  return await pending;
}
