import { AGENT_RUN_TERMINAL_RETRY_GRACE_MS } from "../../agents/agent-run-terminal-outcome.js";
import { waitForExecYieldWake } from "../../agents/bash-process-registry.js";
import { setSafeTimeout } from "../../utils/timer-delay.js";
import { onAgentRunResume, readAgentRunResume } from "./agent-job.js";

export type CommandResume = { awaited: false } | { awaited: true; runId?: string };

/**
 * Follows a run that yielded to background commands in `sessionKey`: resolves the run that a finished
 * command resumes, `{ awaited: true }` without `runId` when the commands end without a resume or
 * `signal` aborts, and `{ awaited: false }` when the run awaits no command.
 */
export async function waitForCommandResume(
  runId: string,
  sessionKey: string,
  signal: AbortSignal,
): Promise<CommandResume> {
  const known = readAgentRunResume(runId);
  if (known) {
    return { awaited: true, runId: known };
  }
  const commands = waitForExecYieldWake(runId, sessionKey, signal);
  if (!commands) {
    return { awaited: false };
  }
  const resume = Promise.withResolvers<CommandResume>();
  const resolve = () => resume.resolve({ awaited: true, runId: readAgentRunResume(runId) });
  const stop = onAgentRunResume(runId, resolve);
  let timer: ReturnType<typeof setSafeTimeout> | undefined;
  void commands.then((adopted) => {
    if (!adopted || readAgentRunResume(runId)) {
      resolve();
      return;
    }
    timer = setSafeTimeout(resolve, AGENT_RUN_TERMINAL_RETRY_GRACE_MS);
    timer.unref?.();
  });
  try {
    return await resume.promise;
  } finally {
    stop();
    clearTimeout(timer);
  }
}
