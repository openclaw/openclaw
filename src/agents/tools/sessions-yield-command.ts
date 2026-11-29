import { captureExecRequestOwners } from "../../infra/exec-request-context.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { readToolResultStatus } from "../tool-result-error.js";
import { jsonResult } from "./common.js";
import { handoffSessionTool } from "./session-tool-handoff.js";
import type { ObserveCommandExit, SessionsYieldCallback } from "./sessions-yield-tool.js";

/** The native harness watches one terminal. The normal tool handoff owns its chat continuation. */
export async function handoffCommandExit(params: {
  handle: string;
  runId: string;
  sessionId: string;
  observe: ObserveCommandExit;
  onYield: SessionsYieldCallback;
  signal?: AbortSignal;
}) {
  const operation = findSessionControllerOperationByRunId(params.runId);
  const requestOwners = captureExecRequestOwners(params);
  const watch = operation && (await params.observe(params.handle, params.signal));
  if (!watch) {
    return jsonResult({
      status: "nothing_pending",
      message:
        "No retained command in this turn could be armed. Collect the original command handle manually.",
    });
  }
  try {
    const admission = await handoffSessionTool({
      name: "sessions_yield",
      sessionId: params.sessionId,
      runId: params.runId,
      operation,
      requestOwners,
      signal: params.signal,
      onYield: params.onYield,
      retainRequester: true,
      retainWork: ({ signal }) => {
        signal.throwIfAborted();
        signal.addEventListener("abort", watch.release, { once: true });
        return () => {
          signal.removeEventListener("abort", watch.release);
          watch.release();
        };
      },
      run: async ({ signal, assertCurrent }) => {
        signal.throwIfAborted();
        const exitCode = await watch.exit;
        assertCurrent();
        return { exitCode };
      },
      formatResult: (result) =>
        typeof result.exitCode === "number"
          ? `Command session ${params.handle} exited with code ${result.exitCode}. Collect its retained output using the original handle.`
          : "Automatic collection is unavailable. Check the original command handle manually.",
    });
    if (readToolResultStatus(admission) !== "started") {
      watch.release();
      return admission;
    }
    return jsonResult({ status: "yielded", commandSessionId: params.handle });
  } catch (error) {
    watch.release();
    throw error;
  }
}
