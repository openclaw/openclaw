import { AsyncLocalStorage } from "node:async_hooks";
import { Type } from "typebox";
import {
  getAgentToolExecutionContext,
  type AgentToolPendingInput,
} from "../../../packages/agent-core/src/tool-execution-context.js";
import { getRuntimeConfig } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createAbortError } from "../../infra/abort-signal.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { bindAgentToolExecutionLocation } from "../agent-tool-metadata.js";
import { sanitizeRunStatusText } from "../run-status-text.js";
import { optionalPositiveIntegerSchema, optionalStringEnum } from "../schema/typebox.js";
import {
  matchesSubagentChildSessionOwner,
  resolveSubagentChildAgentId,
} from "../subagents/registry/subagent-child-owner-match.js";
import {
  ensureSubagentControllerOwnsRun,
  listControlledSubagentRunFacts,
  resolveSubagentControllerIdentity,
} from "../subagents/registry/subagent-control-scope.js";
import {
  DEFAULT_RECENT_MINUTES,
  killSubagentRunAdmin,
  buildControlledSubagentRunsReadContext,
  MAX_RECENT_MINUTES,
} from "../subagents/registry/subagent-control.js";
import type { ResolvedSubagentController } from "../subagents/registry/subagent-control.types.js";
import { createSubagentControllerRead } from "../subagents/registry/subagent-controller-read.js";
import {
  observeSubagentExecution,
  resolveYieldedLeafPausedForMs,
} from "../subagents/registry/subagent-execution-observation.js";
import { subagentWorkerOutcomeStatus } from "../subagents/registry/subagent-lifecycle-events.js";
import {
  buildSubagentList,
  readSubagentListSessionEntries,
} from "../subagents/registry/subagent-list.js";
import { subagentRuns } from "../subagents/registry/subagent-registry-memory.js";
import { assertSubagentRegistryWriteSourceCurrent } from "../subagents/registry/subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "../subagents/registry/subagent-registry-publication.js";
import type { SubagentRunReadRecord } from "../subagents/registry/subagent-registry-read.types.js";
import {
  getSubagentSessionListReadSnapshotIdentity,
  prepareSubagentRunsSnapshotForRunIds,
  prepareSubagentSessionListReadCache,
} from "../subagents/registry/subagent-registry-state.js";
import type { SubagentRunRecord } from "../subagents/registry/subagent-registry.types.js";
import { isSubagentPausedByYield } from "../subagents/registry/subagent-requester-turn-custody.js";
import {
  getSubagentRunIdentity,
  isSameSubagentRunOwner,
} from "../subagents/registry/subagent-run-generation.js";
import {
  jsonResult,
  readNonNegativeIntegerParam,
  readPositiveIntegerParam,
  readStringArrayParam,
  readToolStringParam,
  ToolInputError,
  type AnyAgentTool,
} from "./common.js";
import {
  matchesSubagentCorrelationSelection,
  projectSubagentCorrelation,
  type SubagentCorrelationSelection,
} from "./subagent-correlation.js";

const SUBAGENT_ACTIONS = ["list", "wait", "cancel"] as const;
const SubagentsToolSchema = Type.Object({
  action: optionalStringEnum(SUBAGENT_ACTIONS),
  recentMinutes: optionalPositiveIntegerSchema(),
  runId: Type.Optional(Type.String()),
  runIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 32 })),
  metadataOnly: Type.Optional(
    Type.Boolean({
      description: "Wait only: content-free correlation and recorded completion evidence.",
    }),
  ),
  expectedGenerations: Type.Optional(
    Type.Array(
      Type.Object({
        runId: Type.String({ minLength: 1 }),
        generation: Type.Integer({ minimum: 1 }),
        rearmGeneration: Type.Optional(Type.Integer({ minimum: 0 })),
      }),
      { minItems: 1, maxItems: 32 },
    ),
  ),
  timeoutSeconds: Type.Optional(
    Type.Integer({
      minimum: 0,
      maximum: 60,
      description: "Wait duration in integer seconds, 0–60 (default: 30). Use 0 for a snapshot.",
    }),
  ),
});
type SubagentsToolOptions = {
  agentSessionKey?: string;
  agentId?: string;
  config?: OpenClawConfig;
};
function mapRun(
  run: SubagentRunRecord,
  now: number,
  snapshot: ReadonlyMap<string, SubagentRunRecord>,
) {
  // Observe announced children from the snapshot, as the list does; a parent waiting on them is not a leaf.
  const pausedForMs = resolveYieldedLeafPausedForMs(
    run,
    observeSubagentExecution(run, isSubagentPausedByYield(run) ? snapshot.values() : []),
    now,
  );
  const ended = subagentWorkerOutcomeStatus(run.endedReason, run.execution.outcome);
  return {
    runId: run.runId,
    sessionKey: run.childSessionKey,
    label: sanitizeRunStatusText(run.label, { maxChars: 80 }) || undefined,
    status: isSubagentPausedByYield(run) ? "waiting" : run.execution.status,
    // An ended reason alone (a stop without a recorded outcome) still reports how the run ended.
    // A stop is not an error, so its recorded termination text is not repeated.
    outcome:
      run.execution.outcome || run.endedReason
        ? {
            status: ended,
            error:
              ended === "killed"
                ? undefined
                : sanitizeRunStatusText(run.execution.outcome?.error, {
                    errorContext: true,
                    maxChars: 120,
                  }) || undefined,
          }
        : undefined,
    deliveryStatus: run.delivery?.status,
    requesterDelivery: run.delivery?.requesterDelivery,
    startedAt: run.execution.startedAt,
    endedAt: run.execution.endedAt,
    ...(pausedForMs === undefined ? {} : { pausedForMs }),
  };
}

// Only the current tree grants visibility. A settled predecessor cannot extend it.
function isReadablePredecessor(run: SubagentRunRecord, readable: SubagentRunReadRecord[]): boolean {
  if (run.execution.status !== "terminal" || isSubagentPausedByYield(run)) {
    return false;
  }
  return readable.some(
    (current) =>
      current.requesterSessionKey === run.requesterSessionKey &&
      current.requesterAgentId === run.requesterAgentId &&
      current.requesterStorePath === run.requesterStorePath &&
      current.controllerSessionKey === run.controllerSessionKey &&
      current.controllerStorePath === run.controllerStorePath &&
      matchesSubagentChildSessionOwner(current, run.childSessionKey, run.childAgentId),
  );
}

function waitForSelectedRuns(params: {
  runIds: string[];
  readRuns: (snapshot: ReadonlyMap<string, SubagentRunRecord>) => SubagentRunRecord[];
  timeoutMs: number;
  signal?: AbortSignal;
  pendingInput?: AgentToolPendingInput;
  metadataOnly?: boolean;
}) {
  // A publisher's temporary scope must not own preparation started by its wake.
  const inWaitContext = AsyncLocalStorage.snapshot();
  const read = (snapshot: ReadonlyMap<string, SubagentRunRecord>) => {
    const visible = new Map(params.readRuns(snapshot).map((task) => [task.runId, task]));
    const tasks = params.runIds.flatMap((runId) => {
      const task = visible.get(runId);
      return task ? [task] : [];
    });
    const now = Date.now();
    const unavailable = params.runIds.filter((runId) => !visible.has(runId));
    const attention = tasks.filter((task) => {
      // Observes without children, so a parent waiting on announced children stays in attention.
      const wait = observeSubagentExecution(task, []).wait;
      return task.delivery?.status === "suspended" || wait?.kind === "external";
    });
    const completed = tasks.filter(
      (task) => task.execution.status === "terminal" && !isSubagentPausedByYield(task),
    );
    return {
      reason: unavailable.length
        ? "unavailable"
        : attention.length
          ? "attention"
          : completed.length
            ? "completed"
            : undefined,
      runs: tasks.map((task) =>
        params.metadataOnly ? projectSubagentCorrelation(task) : mapRun(task, now, snapshot),
      ),
      completed: completed.map((task) => task.runId),
      attention: attention.map((task) => task.runId),
      ...(unavailable.length ? { unavailable } : {}),
    };
  };
  return new Promise<ReturnType<typeof read>>((resolve, reject) => {
    let settled = false;
    let preparation: Promise<void> | undefined;
    let prepared: Awaited<ReturnType<typeof prepareSubagentRunsSnapshotForRunIds>> | undefined;
    let timedOut = params.timeoutMs === 0;
    let abortError: Error | undefined;
    const cleanup = () => {
      unsubscribe();
      unsubscribeInput?.();
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: unknown) => {
      settled = true;
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error), { cause: error }));
    };
    const finish = () =>
      inWaitContext(() => {
        if (settled || preparation) {
          return;
        }
        try {
          const compactReady = getSubagentSessionListReadSnapshotIdentity();
          // Another reader's accepted recovery also keeps custody through abort.
          if (!compactReady || !prepared) {
            preparation = !compactReady
              ? prepareSubagentSessionListReadCache()
              : prepareSubagentRunsSnapshotForRunIds(subagentRuns, params.runIds, {
                  yieldedChildren: true,
                }).then((snapshot) => {
                  prepared = snapshot;
                });
            void preparation.then(
              () => {
                preparation = undefined;
                finish();
              },
              (error: unknown) => {
                preparation = undefined;
                fail(error);
              },
            );
            return;
          }
          if (abortError) {
            fail(abortError);
            return;
          }
          const result = prepared.consume(read);
          if (!result.ready) {
            prepared = undefined;
            finish();
            return;
          }
          const state = result.value;
          const inputPending = params.pendingInput?.hasPending() === true;
          if (!timedOut && !state.reason && !inputPending) {
            return;
          }
          settled = true;
          cleanup();
          resolve({ ...state, reason: state.reason ?? (inputPending ? "input" : "timeout") });
        } catch (error) {
          fail(error);
        }
      });
    const onAbort = () => {
      abortError = createAbortError("subagents wait aborted; tasks continue running.");
      // Accepted preparation keeps custody until both the read and cleanup settle.
      finish();
    };
    let wakeQueued = false;
    const wake = () => {
      if (wakeQueued || settled) {
        return;
      }
      wakeQueued = true;
      // The publisher retires its mutation before a reader checks the resulting identity.
      queueMicrotask(() => {
        wakeQueued = false;
        finish();
      });
    };
    const unsubscribe = subscribeSubagentRunChanges("persistence", wake);
    const unsubscribeInput = params.pendingInput?.subscribe(wake);
    params.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      finish();
    }, params.timeoutMs);
    if (params.signal?.aborted) {
      onAbort();
    } else {
      // Subscribe before reading so completion cannot be lost between those operations.
      finish();
    }
  });
}

export function createSubagentsTool(opts: SubagentsToolOptions = {}): AnyAgentTool {
  const readScope = (
    readController: ReturnType<typeof createSubagentControllerRead>["read"],
    selectedRunId?: string,
  ) => {
    const cfg = opts.config ?? getRuntimeConfig();
    const controller = readController();
    if (!controller.controllerAgentId) {
      throw new ToolInputError("Subagent controller agent required");
    }
    const readable = new Map<string, SubagentRunReadRecord>();
    const controlled = new Set<string>();
    const pending: Array<
      Pick<ResolvedSubagentController, "controllerSessionKey" | "controllerAgentId">
    > = [controller];
    const visited = new Set<string>();
    while (pending.length) {
      const current = pending.shift()!;
      const identity = current.controllerAgentId + "\0" + current.controllerSessionKey;
      if (visited.has(identity)) {
        continue;
      }
      visited.add(identity);
      const entries = listControlledSubagentRunFacts(
        current.controllerSessionKey,
        current.controllerAgentId,
        cfg,
        selectedRunId,
      );
      for (const entry of entries) {
        readable.set(entry.runId, entry);
        if (
          controller.controlScope !== "children" ||
          ensureSubagentControllerOwnsRun({ cfg, controller: current, entry })
        ) {
          continue;
        }
        controlled.add(entry.runId);
        pending.push(
          resolveSubagentControllerIdentity({
            cfg,
            agentSessionKey: entry.childSessionKey,
            agentId: entry.childAgentId,
          }),
        );
      }
    }
    return { cfg, controller, readable: [...readable.values()], controlled };
  };
  const tool: AnyAgentTool = {
    label: "Subagents",
    name: "subagents",
    parameters: SubagentsToolSchema,
    repeatable: { actions: ["list", "wait"] },
    description:
      "List native subagents, wait for selected runIds, or cancel a runId and its descendants. A wait timeout never cancels execution or consumes completion delivery. Never loop-poll list; check status only on demand, debug, or intervention. Follow each spawn's accepted completion mode.",
    execute: async (_toolCallId, args, signal) => {
      const params = args as Record<string, unknown>;
      const action = readToolStringParam(params, "action") ?? "list";
      const metadataOnly = params.metadataOnly === true;
      if ((metadataOnly || params.expectedGenerations !== undefined) && action !== "wait") {
        throw new ToolInputError("Correlation options are only supported by wait");
      }
      if (params.expectedGenerations !== undefined && !metadataOnly) {
        throw new ToolInputError("expectedGenerations requires metadataOnly");
      }
      const requestedRunId =
        action === "cancel" ? readToolStringParam(params, "runId", { required: true }) : undefined;
      const source = action === "cancel" ? captureOpenClawStateWorkerContext() : undefined;
      let selection:
        | {
            entry: SubagentRunRecord;
            generation: SubagentRunRecord["generation"];
            createdAt: number;
          }
        | undefined;
      const assertSelection = () => {
        if (!source || !requestedRunId) {
          return;
        }
        signal?.throwIfAborted();
        assertSubagentRegistryWriteSourceCurrent(source);
        // A missing live row may still be hydrating. Only the native owner can establish it.
        const entry = subagentRuns.get(requestedRunId);
        if (!selection && entry) {
          selection = {
            entry,
            generation: entry.generation,
            createdAt: entry.createdAt,
          };
        }
        if (selection) {
          if (
            !entry ||
            !isSameSubagentRunOwner(entry, selection.entry) ||
            entry.generation !== selection.generation ||
            entry.createdAt !== selection.createdAt
          ) {
            throw new Error("Subagent cancellation selection changed during preparation");
          }
        }
      };
      const controllerRead = createSubagentControllerRead({
        config: () => opts.config ?? getRuntimeConfig(),
        agentSessionKey: opts.agentSessionKey,
        agentId: opts.agentId,
        assertCurrent: assertSelection,
      });
      const readCurrentScope = () => readScope(controllerRead.read, requestedRunId);
      const prepareRead = () => {
        assertSelection();
        if (!getSubagentSessionListReadSnapshotIdentity()) {
          return prepareSubagentSessionListReadCache();
        }
        return controllerRead.prepare();
      };
      try {
        for (let pending = prepareRead(); pending; pending = prepareRead()) {
          await pending;
        }
        signal?.throwIfAborted();
        if (action === "wait") {
          const runIds = [...new Set(readStringArrayParam(params, "runIds", { required: true }))];
          if (runIds.length > 32) {
            throw new ToolInputError("At most 32 runIds may be waited for");
          }
          const expected = new Map<string, SubagentCorrelationSelection>();
          if (params.expectedGenerations !== undefined) {
            if (
              !Array.isArray(params.expectedGenerations) ||
              params.expectedGenerations.length > 32
            ) {
              throw new ToolInputError("expectedGenerations must select at most 32 runs");
            }
            for (const value of params.expectedGenerations) {
              if (!value || typeof value !== "object") {
                throw new ToolInputError("Invalid expected generation");
              }
              const item = value as Record<string, unknown>;
              const runId = readToolStringParam(item, "runId", { required: true });
              const generation = readPositiveIntegerParam(item, "generation");
              const rearmGeneration = readNonNegativeIntegerParam(item, "rearmGeneration");
              if (!runId || !generation || !runIds.includes(runId) || expected.has(runId)) {
                throw new ToolInputError(
                  "Expected generations must uniquely select requested runIds",
                );
              }
              expected.set(runId, { runId, generation, rearmGeneration });
            }
          }
          // This wait observes its initial owner/cohort, never an in-place replacement.
          const selected = new Map<string, string>();
          return jsonResult({
            status: "ok",
            action,
            ...(await waitForSelectedRuns({
              runIds,
              readRuns: (snapshot) => {
                const { readable } = readCurrentScope();
                const requested = runIds.flatMap((id) => snapshot.get(id) ?? []);
                if (!metadataOnly) {
                  const visible = new Set(readable.map((entry) => entry.runId));
                  return requested.filter(
                    (run) => visible.has(run.runId) || isReadablePredecessor(run, readable),
                  );
                }
                const visible = new Map(readable.map((entry) => [entry.runId, entry]));
                return requested.filter((entry) => {
                  const authorized = visible.get(entry.runId);
                  if (
                    !authorized ||
                    getSubagentRunIdentity(entry) !== getSubagentRunIdentity(authorized) ||
                    entry.controllerSessionKey !== authorized.controllerSessionKey ||
                    !matchesSubagentCorrelationSelection(entry, expected.get(entry.runId))
                  ) {
                    return false;
                  }
                  const identity = JSON.stringify([
                    getSubagentRunIdentity(entry),
                    entry.generation,
                    entry.controllerSessionKey,
                    entry.requesterTurnRunId,
                    entry.requesterSettleWake?.requesterRunId,
                    entry.requesterSettleWake?.rearmGeneration,
                    entry.requesterSettleWake?.batchRunIds,
                  ]);
                  const initial = selected.get(entry.runId);
                  if (initial === undefined) {
                    selected.set(entry.runId, identity);
                    return true;
                  }
                  return initial === identity;
                });
              },
              timeoutMs:
                Math.min(60, readNonNegativeIntegerParam(params, "timeoutSeconds") ?? 30) * 1000,
              signal,
              pendingInput: getAgentToolExecutionContext()?.pendingInput,
              metadataOnly,
            })),
          });
        }
        if (action === "list") {
          const cfg = opts.config ?? getRuntimeConfig();
          const controller = controllerRead.read();
          const readContext = await buildControlledSubagentRunsReadContext(
            controller.controllerSessionKey,
            controller.controllerAgentId,
            cfg,
            Math.min(
              MAX_RECENT_MINUTES,
              readPositiveIntegerParam(params, "recentMinutes") ?? DEFAULT_RECENT_MINUTES,
            ),
          );
          const list = buildSubagentList({
            context: readContext.list,
            sessionEntries: await readSubagentListSessionEntries(cfg, readContext.list),
          });
          return jsonResult({
            status: "ok",
            action,
            requesterSessionKey: controller.controllerSessionKey,
            callerSessionKey: controller.callerSessionKey,
            callerIsSubagent: controller.callerIsSubagent,
            total: list.total,
            active: list.active.map(({ line: _line, ...view }) => view),
            recent: list.recent.map(({ line: _line, ...view }) => view),
            text: list.text,
          });
        }
        if (action === "cancel") {
          const { cfg, controller, readable, controlled } = readCurrentScope();
          const runId = requestedRunId;
          if (!runId) {
            throw new ToolInputError("Subagent runId required");
          }
          const target = readable.find((run) => run.runId === runId);
          if (!target || !controlled.has(runId)) {
            return jsonResult({
              status: "forbidden",
              error: "Run outside the controlled session tree.",
            });
          }
          const result = await killSubagentRunAdmin(
            {
              cfg,
              sessionKey: target.childSessionKey,
              agentId: resolveSubagentChildAgentId(target),
              expectedRunId: target.runId,
              expectedTaskRunId: target.taskRunId ?? target.runId,
              expectedGeneration: target.generation,
              expectedOwnerKey: target.requesterSessionKey,
            },
            {
              prepareRead,
              assertCurrent: () => {
                signal?.throwIfAborted();
                const current = readCurrentScope();
                if (
                  current.controller.controllerSessionKey !== controller.controllerSessionKey ||
                  current.controller.controllerAgentId !== controller.controllerAgentId ||
                  !current.controlled.has(target.runId) ||
                  !current.readable.some(
                    (run) => run.runId === target.runId && run.generation === target.generation,
                  )
                ) {
                  throw new Error("Subagent cancellation owner changed");
                }
              },
            },
          );
          return jsonResult({
            ...result,
            action,
            runId,
            ...(result.found && result.reason === "no_controller_record"
              ? {
                  warning:
                    "The worker may still be running. Check its status and effects before retrying.",
                }
              : {}),
          });
        }
        throw new ToolInputError("Unsupported subagents action");
      } finally {
        controllerRead.release();
      }
    },
  };
  // A worker reaches this tool over the Gateway; its call must outlive the requested wait.
  bindAgentToolExecutionLocation(tool, {
    kind: "gateway",
    timeout: { argument: "timeoutSeconds", defaultSeconds: 30, paddingMs: 60_000 },
  });
  return tool;
}
