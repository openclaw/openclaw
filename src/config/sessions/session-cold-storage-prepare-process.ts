import { fork, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import {
  getEmbeddedStandaloneRuntimeRoot,
  isEmbeddedStandaloneModule,
} from "../../../cli-invocation.mjs";
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerEnv,
} from "../../infra/runtime-worker-url.js";
import { getSpawnBroker } from "../../process/spawn-broker/context-state.js";
import { resolveTimeoutMs } from "../timeout-defaults.js";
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
  const args = [SQLITE_COLD_PREPARATION_CHILD];
  const execArgv = resolveRuntimeWorkerArgv(entry).slice(0, -1);
  if (!isEmbeddedStandaloneModule(entry.href)) {
    execArgv.push("--max-old-space-size=512");
  }
  const options = {
    env: getEmbeddedStandaloneRuntimeRoot()
      ? resolveRuntimeWorkerEnv(entry, process.env)
      : process.env,
    serialization: "advanced" as const,
  };
  const broker = getSpawnBroker();
  const brokerChild = broker?.spawn(
    process.execPath,
    [...execArgv, fileURLToPath(entry), ...args],
    {
      ...options,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  const child: ChildProcess =
    brokerChild ??
    fork(entry, args, { ...options, execArgv, stdio: ["ignore", "ignore", "inherit", "ipc"] });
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
  const deadline = setTimeout(
    () => {
      failure ??= new Error("Cold transcript preparation timed out");
      stop();
    },
    resolveTimeoutMs("config.sqlite-archive-task", SQLITE_ARCHIVE_TASK_TIMEOUT_MS),
  );
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
  });
  const send = () => {
    const onSendError = (error: unknown) => {
      if (error && !signal.aborted) {
        failure ??= toStringifiedError(error);
        stop();
      }
    };
    try {
      child.send(input, onSendError);
    } catch (error) {
      onSendError(error);
    }
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (signal.aborted) {
      stop();
    } else if (brokerChild) {
      brokerChild.once("spawn", () => {
        const source = brokerChild.stderr;
        if (source) {
          const destination = process.stderr;
          const limit = destination.getMaxListeners();
          try {
            destination.setMaxListeners(0);
            source.pipe(destination, { end: false });
          } finally {
            destination.setMaxListeners(limit);
          }
          source.once("close", () => source.unpipe(destination));
        }
        if (!brokerChild.killed) {
          send();
        }
      });
    } else {
      send();
    }
    const code = await closed;
    if (
      broker &&
      brokerChild &&
      !brokerChild.notStarted &&
      code === null &&
      brokerChild.signalCode === null
    ) {
      await broker.waitForCleanup();
    }
    signal.throwIfAborted();
    if (failure || code !== 0 || !results) {
      throw failure ?? new Error(`Cold transcript preparation exited with code ${code}`);
    }
    return results;
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
    await Promise.all([...paths].map((filePath) => rm(filePath, { force: true })));
  }
}
