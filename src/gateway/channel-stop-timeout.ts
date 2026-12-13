import { settlesWithin } from "../shared/settle-within.js";

export async function waitForChannelStopGracefully(
  task: Promise<unknown> | undefined,
  timeoutMs: number,
) {
  if (!task) {
    return true;
  }
  return await settlesWithin(
    task.catch(() => undefined),
    timeoutMs,
  );
}
