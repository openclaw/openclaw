import { PluginInstanceUnavailableError } from "./plugin-instance-error.js";

export function isPluginReloadingError(error: unknown): error is PluginInstanceUnavailableError {
  return error instanceof PluginInstanceUnavailableError && error.replacement !== undefined;
}

export async function retryAfterPluginReplacement<T>(run: () => T | PromiseLike<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isPluginReloadingError(error)) {
      throw error;
    }
    await error.replacement;
    return await run();
  }
}
