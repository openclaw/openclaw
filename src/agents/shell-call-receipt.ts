import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  attachInternalToolResultProvenance,
  getInternalToolResultProvenance,
} from "../../packages/agent-core/src/internal-hooks.js";
import {
  bindShellResultObservation,
  type ShellCallReceipt,
} from "../config/sessions/transcript-shell-receipt.js";
import { processSessionInstanceId, type ProcessSession } from "./bash-process-registry.js";
import type { ExecToolDetails } from "./bash-tools.exec-result.types.js";
import { isMutatingToolCall } from "./tool-mutation.js";

export type SearchPoll = {
  kind: "partial" | "timeout" | "completed";
  key: string;
  at: number;
  process: string;
};
const launchKeys = new WeakMap<ProcessSession, string>();

export function bindSearchLaunch(
  session: ProcessSession,
  mode: "child" | "pty",
  argv: readonly string[],
  cwd: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
): void {
  if (env && !isMutatingToolCall("exec", { command: session.command })) {
    launchKeys.set(
      session,
      sha256Hex(
        JSON.stringify([
          mode,
          argv,
          cwd,
          Object.keys(env)
            .toSorted()
            .map((k) => [k, env[k]]),
        ]),
      ),
    );
  }
}
const searchPolls = new WeakMap<object, SearchPoll & { callId: string }>();
const processReceipts = new WeakMap<ProcessSession, ShellCallReceipt>();

export function bindShellProcess(
  session: ProcessSession,
  receipt: ShellCallReceipt | undefined,
): void {
  if (receipt) {
    processReceipts.set(session, receipt);
  }
}

// The registry retains the exact same object after exit. A reused public process id
// or a poll from a different run cannot attribute an effect to this invocation.
export function markShellPollResult<T extends object>(
  result: T,
  session: ProcessSession,
  pollCallId: string,
  partialStdout: boolean,
): T {
  if (!isShellCleanupCertain(session)) {
    return result;
  }
  const receipt = processReceipts.get(session);
  const exited = hasObservedExit(session);
  if (receipt && exited) {
    bindShellResultObservation(result, { ...receipt, callId: pollCallId });
  }
  const completed = exited && session.terminalStatus === "completed" && session.exitCode === 0;
  const timedOut =
    session.exitReason === "overall-timeout" &&
    !getInternalToolResultProvenance(result) &&
    !isMutatingToolCall("exec", { command: session.command });
  if (!timedOut && !(completed && launchKeys.has(session))) {
    return result;
  }
  const process = processSessionInstanceId(session);
  const key = JSON.stringify([
    launchKeys.get(session) ?? process,
    session.startedByRunId ?? receipt?.runId ?? session.id,
    session.scopeKey,
    session.sessionKey,
    session.agentId,
    session.sandboxContainerName,
    session.cwd,
    session.command.trim(),
  ]);
  return bindSearchPoll(result, pollCallId, {
    process,
    kind: completed ? "completed" : partialStdout ? "partial" : "timeout",
    key,
    at: completed ? session.startedAt : (session.endedAt ?? Date.now()),
  });
}

function bindSearchPoll<T extends object>(result: T, callId: string, poll: SearchPoll): T {
  const token = getInternalToolResultProvenance(result) ?? {};
  searchPolls.set(token, { ...poll, callId });
  return attachInternalToolResultProvenance(result, token);
}

export function bindDispatchedSearchPoll<T extends object>(
  dispatch: T,
  parentCallId: string,
  result: unknown,
  toolCallId: string,
): T {
  const poll = readSearchPoll(result, toolCallId);
  return poll ? bindSearchPoll(dispatch, parentCallId, poll) : dispatch;
}

export function readSearchPoll(
  result: unknown,
  callId: string | undefined,
): SearchPoll | undefined {
  const token =
    result && typeof result === "object" ? getInternalToolResultProvenance(result) : undefined;
  const poll = token && searchPolls.get(token);
  return poll && poll.callId === callId ? poll : undefined;
}

export function isShellCleanupCertain(
  session: Pick<ProcessSession, "cleanupUncertain" | "finalizationFailed">,
): boolean {
  return !session.cleanupUncertain && !session.finalizationFailed;
}

export function hasObservedExit<
  T extends {
    exitCode?: number | null;
    exitReason?: string;
    exitSignal?: string | number | null;
    noOutputTimedOut?: boolean;
  },
>(result: T): result is T & { exitCode: number } {
  // Remote nodes may report only an exit code. When the supervisor has a cause,
  // a kill, cancellation or memory limit cannot establish the command's effect.
  return (
    typeof result.exitCode === "number" &&
    (!result.exitReason || result.exitReason === "exit") &&
    !result.exitSignal &&
    !result.noOutputTimedOut
  );
}

/** Only the native shell can bind an observed process result to its pre-dispatch identity. */
export function markShellCallResult<T extends { details: ExecToolDetails }>(
  result: T,
  receipt: ShellCallReceipt | undefined,
  session?: ProcessSession,
): T {
  const detail = result.details;
  if (
    receipt &&
    // The root can exit normally while the process owner still cannot confirm its descendants stopped.
    (!session || isShellCleanupCertain(session)) &&
    !getInternalToolResultProvenance(result) &&
    (detail.status === "completed" || detail.status === "failed") &&
    (detail.reason === "not-dispatched" ||
      detail.reason === "permission-missing" ||
      detail.reason === "policy-denied" ||
      (detail.reason !== "outcome-unknown" && !detail.timedOut && hasObservedExit(detail)))
  ) {
    return bindShellResultObservation(result, receipt);
  }
  return result;
}
