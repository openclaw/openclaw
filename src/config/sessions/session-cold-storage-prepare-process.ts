import { fork } from "node:child_process";
import { rm } from "node:fs/promises";
import { getEmbeddedStandaloneRuntimeRoot } from "../../../cli-invocation.mjs";
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerEnv,
} from "../../infra/runtime-worker-url.js";
import {
  SQLITE_COLD_PREPARATION_CHILD,
  type SessionColdBatchInput,
  type SessionColdBatchPrepared,
} from "./session-accessor.sqlite-archive-types.js";
import { SQLITE_ARCHIVE_TASK_TIMEOUT_MS } from "./session-accessor.sqlite-archive-worker-lifetime.js";
import type { SessionColdSource } from "./session-cold-storage.types.js";

export type ColdPreparationReply =
  | { type: "cold-prepared"; results: SessionColdBatchPrepared[] }
  | { type: "archive-temporary-file"; filePath: string; retained: boolean }
  | { type: "error"; message: string };

export async function prepareColdArchiveInProcess(
  input: SessionColdBatchInput & { source: SessionColdSource },
  signal: AbortSignal,
): Promise<SessionColdBatchPrepared[]> {
  signal.throwIfAborted();
  const entry = resolveRuntimeProcessEntrypointUrl("sessionTranscriptArchive");
  const child = fork(entry, [SQLITE_COLD_PREPARATION_CHILD], {
    env: getEmbeddedStandaloneRuntimeRoot()
      ? resolveRuntimeWorkerEnv(entry, process.env)
      : process.env,
    execArgv: [...resolveRuntimeWorkerArgv(entry).slice(0, -1), "--max-old-space-size=512"],
    serialization: "advanced",
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const paths = new Set<string>();
  let results: SessionColdBatchPrepared[] | undefined;
  let failure: Error | undefined;
  child.on("message", (reply: ColdPreparationReply) => {
    if (reply.type === "archive-temporary-file") {
      if (reply.retained) {
        paths.add(reply.filePath);
      } else {
        paths.delete(reply.filePath);
      }
    } else if (reply.type === "error") {
      failure ??= new Error(reply.message);
    } else {
      results = reply.results;
    }
  });
  child.on("error", (error) => {
    failure ??= error;
  });
  const stop = () => {
    child.kill("SIGKILL");
  };
  const deadline = setTimeout(() => {
    failure ??= new Error("Cold transcript preparation timed out");
    stop();
  }, SQLITE_ARCHIVE_TASK_TIMEOUT_MS);
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
  });
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (signal.aborted) {
      stop();
    } else {
      child.send(input, (error) => {
        if (error && !signal.aborted) {
          failure ??= error;
          stop();
        }
      });
    }
    const code = await closed;
    signal.throwIfAborted();
    if (failure || code !== 0 || !results) {
      throw failure ?? new Error(`Cold transcript preparation exited with code ${code}`);
    }
    return results;
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
    if (child.exitCode === null && child.signalCode === null) {
      stop();
      await closed;
    }
    await Promise.all([...paths].map((filePath) => rm(filePath, { force: true })));
  }
}
