import { createSubsystemLogger } from "../logging/subsystem.js";
import { createBoundedLineFramer } from "../process/bounded-line-framer.js";
import {
  appendCapturedOutput,
  appendPreservedOutputLines,
  createCapturedOutputBuffers,
  finalizeCapturedOutput,
} from "../process/exec-output.js";
import {
  parseWorkerProcessMessage,
  type WorkerProcessMessage,
} from "../worker/worker-process-protocol.js";
import { parseWorkerStartupPhase } from "../worker/worker-startup-timing.js";
import type { NodeWorkerTerminalState } from "./node-worker-launch-store.js";
import type { NodeWorkerChildAdapter } from "./node-worker-launch-transport.js";
import {
  NODE_WORKER_STDERR_MAX_BYTES,
  NODE_WORKER_STDOUT_MAX_BYTES,
  parseNodeWorkerOutput,
  sanitizeNodeWorkerDiagnostic,
  type NodeWorkerCredentialScrubber,
} from "./node-worker-output.js";

const log = createSubsystemLogger("node/worker");

export type NodeWorkerTerminalOutcome = Readonly<{
  state: NodeWorkerTerminalState;
  resultJson?: string;
  errorText?: string;
}>;

type NodeWorkerChildObservation = {
  adapter: NodeWorkerChildAdapter;
  journalReady: Promise<void>;
  scrubber: NodeWorkerCredentialScrubber;
  connectionFailure: { errorText?: string };
  stopState?: Extract<NodeWorkerTerminalState, "cancelled" | "interrupted">;
};

type NodeWorkerChildCompletion = Readonly<{
  kind: "confirmed" | "deferred";
  outcome: NodeWorkerTerminalOutcome;
}>;

/** Report cleanup facts without releasing supervisor ownership or capacity. */
export async function observeNodeWorkerChild(
  active: NodeWorkerChildObservation,
  onResult: (frame: WorkerProcessMessage) => Promise<void>,
  currentTurnId: () => string | undefined,
  cleanupContainer?: () => Promise<void>,
): Promise<NodeWorkerChildCompletion> {
  const outcome = await observeNodeWorkerChildOutput(active, onResult, currentTurnId);
  try {
    const cleanup = await active.adapter.waitForExtinction?.();
    if (!cleanupContainer && cleanup && cleanup.status === "uncertain") {
      throw new Error(`node worker process cleanup is uncertain: ${cleanup.reason}`, {
        cause: cleanup,
      });
    }
  } catch (error) {
    return {
      kind: "deferred",
      outcome: {
        state: active.stopState ?? "failed",
        errorText: sanitizeNodeWorkerDiagnostic(
          error,
          "node worker process cleanup failed",
          active.scrubber.scrub,
        ),
      },
    };
  }
  if (cleanupContainer) {
    try {
      await cleanupContainer();
    } catch {
      // Preserve the result while the supervisor retains the container for a later retry.
      return { kind: "deferred", outcome };
    }
  }
  return { kind: "confirmed", outcome };
}

/** Turn results settle independently; the supervisor retains physical cleanup ownership. */
async function observeNodeWorkerChildOutput(
  active: NodeWorkerChildObservation,
  onResult: (frame: WorkerProcessMessage) => Promise<void>,
  currentTurnId: () => string | undefined,
): Promise<NodeWorkerTerminalOutcome> {
  let stdout = "";
  const framer = createBoundedLineFramer(
    NODE_WORKER_STDOUT_MAX_BYTES,
    `worker stdout exceeded ${NODE_WORKER_STDOUT_MAX_BYTES} bytes`,
  );
  let lastResult: string | undefined;
  let outputError: unknown;
  let journaled = false;
  let observationEnded = false;
  let draining: Promise<void> | undefined;
  const recordOutputError = (error: unknown) => {
    outputError ??= error;
    stdout = "";
    framer.clear();
  };
  const failOutput = (error: unknown) => {
    recordOutputError(error);
    active.adapter.kill("SIGKILL");
  };
  const drain = (): Promise<void> => {
    if (draining) {
      return draining;
    }
    if (!journaled || outputError || observationEnded) {
      return Promise.resolve();
    }
    const operation = (async () => {
      try {
        while (stdout) {
          if (observationEnded) {
            break;
          }
          const chunk = Buffer.from(stdout, "utf8");
          stdout = "";
          for (const line of framer.push(chunk)) {
            if (outputError || observationEnded) {
              break;
            }
            const frame = parseWorkerProcessMessage(parseNodeWorkerOutput(line.toString("utf8")));
            if (!frame) {
              throw new Error("worker returned an invalid turn result");
            }
            if (frame.type === "result" && frame.result.status === "not-started") {
              frame.result.errorText = sanitizeNodeWorkerDiagnostic(
                frame.result.errorText,
                "worker admission failed",
                active.scrubber.scrub,
              );
            }
            await onResult(frame);
            if (outputError || observationEnded) {
              break;
            }
            if (frame.type === "result") {
              lastResult = JSON.stringify(frame.result);
            }
          }
        }
      } catch (error) {
        failOutput(error);
      }
    })();
    const result = operation.finally(() => {
      draining = undefined;
    });
    draining = result;
    return result;
  };
  let stderr = createCapturedOutputBuffers();
  let diagnosticTurnId = currentTurnId();
  const currentStderr = () => {
    if (diagnosticTurnId !== currentTurnId()) {
      // Old raw diagnostics must not outlive the credential scrubber that owns them.
      stderr = createCapturedOutputBuffers();
      diagnosticTurnId = currentTurnId();
    }
    return stderr;
  };
  const consumption = active.adapter.consumeStdout(async (chunk) => {
    if (outputError || observationEnded) {
      return;
    }
    stdout += chunk;
    if (!journaled) {
      if (Buffer.byteLength(stdout, "utf8") > NODE_WORKER_STDOUT_MAX_BYTES) {
        failOutput(new Error(`worker stdout exceeded ${NODE_WORKER_STDOUT_MAX_BYTES} bytes`));
      }
      return;
    }
    await drain();
  });
  void consumption.catch(recordOutputError);
  active.adapter.onStderr((chunk) => {
    if (!observationEnded) {
      const capture = currentStderr();
      appendPreservedOutputLines({
        capture,
        chunk,
        stream: "stderr",
        maxPendingLineBytes: 256,
        maxPreservedOutputLines: 64,
        preserveOutputLine: (line) => {
          const phase = parseWorkerStartupPhase(line);
          if (!phase) {
            return false;
          }
          log.debug("worker startup", phase);
          return true;
        },
      });
      appendCapturedOutput(
        capture,
        chunk,
        NODE_WORKER_STDERR_MAX_BYTES + active.scrubber.maxRepresentationBytes,
        "tail",
      );
    }
  });
  try {
    void active.journalReady
      .then(() => {
        journaled = true;
        return drain();
      })
      .catch(failOutput);
    const exit = await active.adapter.wait();
    await consumption;
    await active.journalReady;
    await drain();
    if (active.stopState) {
      return {
        state: active.stopState,
        errorText:
          active.connectionFailure.errorText ??
          (active.stopState === "cancelled"
            ? "node worker launch cancelled"
            : "node worker launch interrupted during node-host shutdown"),
      };
    }
    if (outputError || framer.pendingByteLength > 0 || (exit.code === 0 && !lastResult)) {
      return {
        state: "failed",
        errorText: sanitizeNodeWorkerDiagnostic(
          outputError ?? new Error("worker exited without a complete turn result"),
          "invalid worker result",
          active.scrubber.scrub,
        ),
      };
    }
    if (exit.code === 0 && exit.signal === null && lastResult) {
      return { state: "completed", resultJson: lastResult };
    }
    const detail = finalizeCapturedOutput(currentStderr(), "tail", true).toString("utf8");
    const exitLabel = exit.signal ? `signal ${exit.signal}` : `exit code ${String(exit.code)}`;
    return {
      state: "failed",
      errorText:
        active.connectionFailure.errorText ??
        sanitizeNodeWorkerDiagnostic(
          `node worker failed with ${exitLabel}${detail ? `: ${detail}` : ""}`,
          "node worker failed",
          active.scrubber.scrub,
        ),
    };
  } catch (error) {
    // A failed wait can leave stdout open under deferred cleanup ownership.
    // Fence new frames, but join the durable write already accepted by this observer.
    observationEnded = true;
    await active.journalReady;
    await draining;
    return {
      state: active.stopState ?? "failed",
      errorText:
        active.connectionFailure.errorText ??
        sanitizeNodeWorkerDiagnostic(error, "node worker wait failed", active.scrubber.scrub),
    };
  } finally {
    observationEnded = true;
    stdout = "";
    framer.clear();
  }
}
