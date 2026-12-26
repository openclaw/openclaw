import { getAgentToolExecutionContext } from "../../packages/agent-core/src/tool-execution-context.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { hasErrnoCode } from "../infra/errors.js";
import { LocalMediaAccessError } from "../media/local-media-access.js";

export async function retryMissingFileAfterEarlierCalls<T>(
  open: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  try {
    return await open();
  } catch (error) {
    const missing =
      hasErrnoCode(error, "ENOENT") ||
      (error instanceof LocalMediaAccessError && error.code === "not-found");
    const settle = missing ? getAgentToolExecutionContext()?.settleEarlierCalls : undefined;
    if (!settle || !(await racePromiseWithAbortSignal(settle(), signal))) {
      throw error;
    }
    return await open();
  }
}
