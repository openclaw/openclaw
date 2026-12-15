import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SessionControllerWatchdogAttempt } from "../sessions/session-controller.watchdog.types.js";
import { createLazyImportLoader } from "../shared/lazy-promise.js";
import {
  type AcceptedSessionSpawn,
  mergeAcceptedSessionSpawnsForRun,
  retireRunOwnedSessionSpawnsForRun,
} from "./accepted-session-spawn.js";
import type { OperationalRunInstanceRef } from "./admitted-run-context.js";
import { resolveSubagentCompletionResultText } from "./subagents/completion/subagent-completion-result.js";
import { capFrozenResultText } from "./subagents/registry/subagent-registry-helpers.js";
import { subscribeSubagentRunChanges } from "./subagents/registry/subagent-registry-publication.js";
import { getLatestLiveSubagentRunByChildSessionKey } from "./subagents/registry/subagent-registry-read.js";
import {
  readRunOwnedPauseQuestion,
  releaseRunOwnedPauseQuestions,
} from "./subagents/registry/subagent-registry-run-pause.js";
import type { SubagentRunRecord } from "./subagents/registry/subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagents/registry/subagent-requester-turn-custody.js";
import { isSameSubagentTask } from "./subagents/registry/subagent-run-generation.js";
import { hasSubagentRunEnded } from "./subagents/registry/subagent-run-liveness.js";

const output = createLazyImportLoader(
  () => import("./subagents/announce/subagent-announce-output.js"),
);

const WAITING_NOTE =
  "It stopped to wait for a reply. This run cannot reply to it; if you need its work, spawn a new subagent with the missing information.";

function retireOwned(run: OperationalRunInstanceRef, runIds: readonly string[]) {
  retireRunOwnedSessionSpawnsForRun(run, runIds);
  releaseRunOwnedPauseQuestions(runIds);
  for (const runId of runIds) {
    deliveredPauses.delete(runId);
  }
}

const UNAVAILABLE_NOTE =
  "Its run record was removed before this run collected it, so its result is not available.";

export type RunOwnedChildResult = {
  runId: string;
  sessionKey: string;
  label?: string;
  status: string;
  result: string;
  error?: string;
};

const handedOff = new Set<string>();

export function handOffRunOwnedResults(ids: readonly string[], acknowledge: () => void) {
  for (const id of ids) {
    handedOff.add(id);
  }
  return () => {
    for (const id of ids) {
      handedOff.delete(id);
    }
    acknowledge();
  };
}

export const isRunOwnedResultHandedOff = (id: string) => handedOff.has(id);

export function runHasNoLaterTurn(run: { oneShotCliRun?: boolean } | undefined): boolean {
  return run?.oneShotCliRun === true;
}

const deliveredPauses = new Set<string>();

const owedChildren = (run: OperationalRunInstanceRef) =>
  mergeAcceptedSessionSpawnsForRun(run).filter((spawn) => spawn.runOwned);

const currentExecution = (spawn: AcceptedSessionSpawn) =>
  getLatestLiveSubagentRunByChildSessionKey(spawn.childSessionKey, (entry) =>
    isSameSubagentTask(entry, { runId: spawn.runId }),
  );

const finished = (entry: SubagentRunRecord) =>
  hasSubagentRunEnded(entry) && !isSubagentPausedByYield(entry);
const waitingForMessage = (entry: SubagentRunRecord) =>
  isSubagentPausedByYield(entry) && entry.waitForMessage === true;

async function readChild(
  entry: SubagentRunRecord,
): Promise<RunOwnedChildResult & { tainted?: true }> {
  if (waitingForMessage(entry)) {
    return {
      runId: entry.runId,
      sessionKey: entry.childSessionKey,
      ...(entry.label ? { label: entry.label } : {}),
      status: "waiting_for_message",
      result: [
        WAITING_NOTE,
        readRunOwnedPauseQuestion(entry.taskRunId ?? entry.runId) &&
          `Its question: ${readRunOwnedPauseQuestion(entry.taskRunId ?? entry.runId)}`,
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }
  const answer =
    entry.execution.outcome?.status === "ok"
      ? await output
          .load()
          .then((loaded) => loaded.readSubagentRunFinalAnswerEvidence(entry))
          .catch(() => undefined)
      : undefined;
  const outcome = entry.execution.outcome;
  const failure =
    (outcome?.status === "error" ? outcome.error : undefined) ??
    (outcome?.status === "ok" ? undefined : entry.endedReason);
  return {
    runId: entry.runId,
    sessionKey: entry.childSessionKey,
    ...(entry.label ? { label: entry.label } : {}),
    status: entry.execution.outcome?.status ?? "ended",
    result: answer
      ? capFrozenResultText(answer.text)
      : (resolveSubagentCompletionResultText(entry) ?? ""),
    ...(failure ? { error: failure } : {}),
    ...(answer?.turnTainted ? { tainted: true as const } : {}),
  };
}

export async function joinRunOwnedChildren(params: {
  run: OperationalRunInstanceRef | undefined;
  signal?: AbortSignal;
  watchdogAttempt?: SessionControllerWatchdogAttempt;
}): Promise<
  | {
      children: RunOwnedChildResult[];
      taints: (shown: readonly RunOwnedChildResult[]) => boolean;
      acknowledge: (delivered?: readonly RunOwnedChildResult[]) => void;
    }
  | undefined
> {
  const { run, signal } = params;
  const owed = run ? owedChildren(run).filter((spawn) => !deliveredPauses.has(spawn.runId)) : [];
  if (!run || owed.length === 0) {
    return undefined;
  }
  let changed = false;
  let wake: (() => void) | undefined;
  const onChange = () => {
    changed = true;
    wake?.();
  };
  const unsubscribe = subscribeSubagentRunChanges("persistence", onChange);
  signal?.addEventListener("abort", onChange, { once: true });
  const settledResults = new Map<string, Promise<RunOwnedChildResult & { tainted?: true }>>();
  try {
    for (;;) {
      changed = false;
      for (const spawn of owed) {
        const entry = currentExecution(spawn);
        if (
          !settledResults.has(spawn.runId) &&
          entry &&
          (finished(entry) || waitingForMessage(entry))
        ) {
          settledResults.set(spawn.runId, readChild(entry));
        }
      }
      if (signal?.aborted) {
        return undefined;
      }
      if (owed.every((spawn) => settledResults.has(spawn.runId) || !currentExecution(spawn))) {
        const results = await Promise.all(
          owed.map(
            (spawn): Promise<RunOwnedChildResult & { tainted?: true }> =>
              settledResults.get(spawn.runId) ??
              Promise.resolve({
                runId: spawn.runId,
                sessionKey: spawn.childSessionKey,
                ...(spawn.label ? { label: spawn.label } : {}),
                status: "unavailable",
                result: UNAVAILABLE_NOTE,
              }),
          ),
        );
        const children = results.map(({ tainted: _tainted, ...child }) => child);
        const tainted = new Set(results.flatMap((child) => (child.tainted ? [child.runId] : [])));
        return {
          children,
          taints: (shown) => shown.some((child) => tainted.has(child.runId)),
          acknowledge: (delivered: readonly RunOwnedChildResult[] = children) => {
            const settled = owed.filter((_, index) => {
              const child = children[index];
              return child !== undefined && delivered.includes(child);
            });
            for (const [index, spawn] of owed.entries()) {
              if (settled.includes(spawn) && children[index]?.status === "waiting_for_message") {
                deliveredPauses.add(spawn.runId);
              }
            }
            retireOwned(
              run,
              settled.flatMap((spawn) => (deliveredPauses.has(spawn.runId) ? [] : [spawn.runId])),
            );
          },
        };
      }
      if (!changed) {
        const wait = params.watchdogAttempt?.beginWait({
          kind: "runtime_owned",
          isCurrent: () => !changed && signal?.aborted !== true,
        });
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
        wait?.close();
      }
    }
  } finally {
    unsubscribe();
    signal?.removeEventListener("abort", onChange);
  }
}

export async function cancelRunOwnedChildren(
  run: OperationalRunInstanceRef,
  config: OpenClawConfig | undefined,
): Promise<void> {
  const owed = owedChildren(run);
  if (owed.length === 0) {
    return;
  }
  const { killSubagentRunAdmin } = await import("./subagents/registry/subagent-control.js");
  const cfg = config ?? (await import("../config/config.js")).getRuntimeConfig();
  const cancelled: AcceptedSessionSpawn[] = [];
  const failed: AcceptedSessionSpawn[] = [];
  for (const spawn of owed) {
    const stopped = await killSubagentRunAdmin({
      cfg,
      sessionKey: spawn.childSessionKey,
      expectedRunId: currentExecution(spawn)?.runId ?? spawn.runId,
      expectedTaskRunId: spawn.runId,
    }).catch((error: unknown) => ({ found: true as const, killed: false, error: String(error) }));
    if (stopped.killed) {
      cancelled.push(spawn);
    } else if (stopped.found && stopped.error !== undefined) {
      failed.push(spawn);
    }
  }
  retireOwned(
    run,
    owed.map((spawn) => spawn.runId),
  );
  const names = (spawns: AcceptedSessionSpawn[]) =>
    spawns
      .map((spawn) => `  ${spawn.label ? `${spawn.label} ` : ""}(${spawn.childSessionKey})`)
      .join("\n");
  if (cancelled.length > 0) {
    process.stderr.write(
      `[openclaw] Cancelled subagents this run started that were still running or waiting for a reply when it ended:\n${names(cancelled)}\n`,
    );
  }
  if (failed.length > 0) {
    process.stderr.write(
      `[openclaw] Could not stop subagents this run started; they may still be running:\n${names(failed)}\n`,
    );
    throw new Error(`Failed to stop ${failed.length} subagent(s) this run started`);
  }
}
