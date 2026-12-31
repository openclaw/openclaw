import { runInDetachedAsyncContext } from "openclaw/plugin-sdk/concurrency-runtime";
import { runUtf8CommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import {
  errorCode,
  inheritedGitEnv,
  MAX_GIT_OUTPUT_BYTES,
  type GitChannel,
  type GitCommand,
  type GitReply,
  type GitRequest,
  type GitResult,
} from "./git-command.js";

async function runGitInBroker(
  command: GitCommand,
  signal: AbortSignal,
): Promise<GitResult | undefined> {
  try {
    const result = await runUtf8CommandWithTimeout(command.argv, {
      cwd: command.cwd,
      input: command.input,
      baseEnv: inheritedGitEnv(),
      env: command.env,
      timeoutMs: command.timeoutMs,
      maxOutputBytes: MAX_GIT_OUTPUT_BYTES,
      joinBrokerCleanup: true,
      signal,
    });
    const complete = result.termination === "exit" && !result.stdoutTruncatedBytes;
    return { status: complete ? result.code : null, stdout: result.stdout };
  } catch (error) {
    switch (errorCode(error)) {
      case "ERR_SPAWN_BROKER_UNAVAILABLE":
        return undefined;
      case "ENOENT":
        return { status: null, stdout: "", missing: true };
      default:
        return { status: null, stdout: "" };
    }
  }
}

export function serveGit(
  { port, signal }: GitChannel,
  previousStopped: Promise<void> = Promise.resolve(),
): () => Promise<void> {
  const replied = new Int32Array(signal);
  const stopped = new AbortController();
  let running = previousStopped;
  port.on("message", ({ id, command }: GitRequest) => {
    running = runInDetachedAsyncContext(async () => {
      await previousStopped;
      const result = await runGitInBroker(command, stopped.signal);
      port.postMessage({ id, result } satisfies GitReply);
      Atomics.add(replied, 0, 1);
      Atomics.notify(replied, 0);
    });
  });
  port.unref();
  return async () => {
    stopped.abort();
    await running;
    port.close();
  };
}
