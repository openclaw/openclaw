import { type ChildProcess, fork } from "node:child_process";
import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import { rm } from "node:fs/promises";
import { isWorkerIdleForPressure } from "@openclaw/worker-runtime";
import { getEmbeddedStandaloneRuntimeRoot } from "../../../cli-invocation.mjs";
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerEnv,
} from "../../infra/runtime-worker-url.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { hasPendingSqliteArchiveWork } from "./session-accessor.sqlite-archive-queue.js";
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

type ColdPreparationOutcome =
  | Exclude<ColdPreparationReply, { type: "archive-temporary-file" }>
  | { type: "closed"; code: number | null };

type ColdPreparationChild = {
  child: ChildProcess;
  stateDir: string | undefined;
  closed: Promise<void>;
  paths: Set<string>;
  failure?: Error;
  idleSince?: number;
  idleTimer?: NodeJS.Timeout;
  settle?: (outcome: ColdPreparationOutcome) => void;
};

const COLD_PREPARATION_IDLE_MS = 5 * 60_000;
const memoryPressure = diagnosticsChannel("openclaw.memory.critical");
const preparations = resolveGlobalSingleton<{ warm?: ColdPreparationChild }>(
  Symbol.for("openclaw.sessionColdPreparationProcess"),
  () => ({}),
  async (state) => {
    const preparation = state.warm;
    if (preparation) {
      retire(preparation);
      await preparation.closed;
    }
  },
);

function onMemoryPressure(critical: unknown) {
  const preparation = preparations.warm;
  if (
    preparation &&
    !preparation.settle &&
    !hasPendingSqliteArchiveWork() &&
    isWorkerIdleForPressure(preparation.idleSince, critical === true)
  ) {
    retire(preparation);
  }
}

function retire(preparation: ColdPreparationChild) {
  unpark(preparation);
  if (preparations.warm === preparation) {
    preparations.warm = undefined;
  }
  preparation.child.kill("SIGKILL");
}

function unpark(preparation: ColdPreparationChild) {
  if (preparation.idleSince === undefined) {
    return;
  }
  clearTimeout(preparation.idleTimer);
  preparation.idleTimer = undefined;
  preparation.idleSince = undefined;
  memoryPressure.unsubscribe(onMemoryPressure);
}

function park(preparation: ColdPreparationChild) {
  preparation.child.unref();
  preparation.child.channel?.unref?.();
  preparation.idleSince = performance.now();
  preparation.idleTimer = setTimeout(() => retire(preparation), COLD_PREPARATION_IDLE_MS);
  preparation.idleTimer.unref();
  memoryPressure.subscribe(onMemoryPressure);
}

function startColdPreparationChild(): ColdPreparationChild {
  const entry = resolveRuntimeProcessEntrypointUrl("sessionTranscriptArchive");
  const child = fork(entry, [SQLITE_COLD_PREPARATION_CHILD], {
    env: getEmbeddedStandaloneRuntimeRoot()
      ? resolveRuntimeWorkerEnv(entry, process.env)
      : process.env,
    execArgv: [...resolveRuntimeWorkerArgv(entry).slice(0, -1), "--max-old-space-size=512"],
    serialization: "advanced",
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  let markClosed!: () => void;
  const preparation: ColdPreparationChild = {
    child,
    stateDir: process.env.OPENCLAW_STATE_DIR,
    closed: new Promise((resolve) => {
      markClosed = resolve;
    }),
    paths: new Set(),
  };
  child.on("message", (reply: ColdPreparationReply) => {
    if (reply.type === "archive-temporary-file") {
      if (reply.retained) {
        preparation.paths.add(reply.filePath);
      } else {
        preparation.paths.delete(reply.filePath);
      }
    } else {
      preparation.settle?.(reply);
    }
  });
  child.on("error", (error) => {
    preparation.failure ??= error;
  });
  child.once("close", (code) => {
    if (preparations.warm === preparation) {
      retire(preparation);
    }
    preparation.settle?.({ type: "closed", code });
    markClosed();
  });
  return preparation;
}

function acquireColdPreparationChild(): ColdPreparationChild {
  const current = preparations.warm;
  if (current) {
    unpark(current);
    const { child } = current;
    if (
      current.stateDir === process.env.OPENCLAW_STATE_DIR &&
      !current.failure &&
      child.connected &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      child.ref();
      child.channel?.ref?.();
      return current;
    }
    retire(current);
  }
  const started = startColdPreparationChild();
  preparations.warm = started;
  return started;
}

function describeFailure(outcome: Exclude<ColdPreparationOutcome, { type: "cold-prepared" }>) {
  return new Error(
    outcome.type === "error"
      ? outcome.message
      : `Cold transcript preparation exited with code ${outcome.code}`,
  );
}

export async function prepareColdArchiveInProcess(
  input: SessionColdBatchInput & { source: SessionColdSource },
  signal: AbortSignal,
): Promise<SessionColdBatchPrepared[]> {
  signal.throwIfAborted();
  const preparation = acquireColdPreparationChild();
  const { child } = preparation;
  const stop = () => {
    child.kill("SIGKILL");
  };
  const deadline = setTimeout(() => {
    preparation.failure ??= new Error("Cold transcript preparation timed out");
    stop();
  }, SQLITE_ARCHIVE_TASK_TIMEOUT_MS);
  signal.addEventListener("abort", stop, { once: true });
  let prepared = false;
  try {
    const outcome = await new Promise<ColdPreparationOutcome>((resolve) => {
      preparation.settle = resolve;
      if (signal.aborted) {
        stop();
      } else {
        child.send(input, (error) => {
          if (error && !signal.aborted) {
            preparation.failure ??= error;
            stop();
          }
        });
      }
    });
    signal.throwIfAborted();
    if (preparation.failure) {
      throw preparation.failure;
    }
    if (outcome.type !== "cold-prepared") {
      throw describeFailure(outcome);
    }
    prepared = true;
    return outcome.results;
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
    preparation.settle = undefined;
    if (!prepared) {
      retire(preparation);
      await preparation.closed;
    }
    await Promise.all([...preparation.paths].map((filePath) => rm(filePath, { force: true })));
    preparation.paths.clear();
    if (prepared && preparations.warm === preparation) {
      park(preparation);
    }
  }
}
