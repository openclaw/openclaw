import { Type } from "typebox";
import { getRuntimeConfig } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readSnakeCaseParamRaw } from "../../param-key.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import {
  optionalNonNegativeIntegerSchema,
  optionalPositiveIntegerSchema,
  optionalStringEnum,
} from "../schema/typebox.js";
import { resolveSubagentChildAgentId } from "../subagents/registry/subagent-child-owner-match.js";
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
  buildSubagentList,
  readSubagentListSessionEntries,
} from "../subagents/registry/subagent-list.js";
import { subagentRuns } from "../subagents/registry/subagent-registry-memory.js";
import { assertSubagentRegistryWriteSourceCurrent } from "../subagents/registry/subagent-registry-persistence.js";
import type { SubagentRunReadRecord } from "../subagents/registry/subagent-registry-read.types.js";
import {
  getSubagentSessionListReadSnapshotIdentity,
  prepareSubagentSessionListReadCache,
} from "../subagents/registry/subagent-registry-state.js";
import type { SubagentRunRecord } from "../subagents/registry/subagent-registry.types.js";
import { isSameSubagentRunOwner } from "../subagents/registry/subagent-run-generation.js";
import {
  jsonResult,
  readNonNegativeIntegerParam,
  readPositiveIntegerParam,
  readToolStringParam,
  ToolInputError,
  type AnyAgentTool,
} from "./common.js";
import { projectSubagentCorrelation } from "./subagent-correlation.js";

const SubagentsToolSchema = Type.Object({
  action: optionalStringEnum(["list", "cancel"] as const, {
    description:
      "Default list. There is no wait action: wait for collector children with agents_wait and their run ids in ids, or end the turn with sessions_yield.",
  }),
  recentMinutes: optionalPositiveIntegerSchema(),
  runId: Type.Optional(Type.String()),
  metadataOnly: Type.Optional(
    Type.Boolean({
      description: "List only. Return recorded parent turn and completion metadata for one runId.",
    }),
  ),
  expectedGeneration: optionalPositiveIntegerSchema(),
  expectedRearmGeneration: optionalNonNegativeIntegerSchema(),
});
type SubagentsToolOptions = {
  agentSessionKey?: string;
  agentId?: string;
  config?: OpenClawConfig;
};

function readMetadataSelection(action: string, params: Record<string, unknown>) {
  const metadataOnly = readSnakeCaseParamRaw(params, "metadataOnly");
  if (metadataOnly !== undefined && typeof metadataOnly !== "boolean") {
    throw new ToolInputError("metadataOnly must be a boolean");
  }
  const expectedGeneration = readPositiveIntegerParam(params, "expectedGeneration");
  const expectedRearmGeneration = readNonNegativeIntegerParam(params, "expectedRearmGeneration");
  if (!metadataOnly) {
    if (expectedGeneration !== undefined || expectedRearmGeneration !== undefined) {
      throw new ToolInputError("Generation checks require metadataOnly: true");
    }
    return undefined;
  }
  if (action !== "list") {
    throw new ToolInputError("metadataOnly requires list");
  }
  return {
    runId: readToolStringParam(params, "runId", { required: true }),
    expectedGeneration,
    expectedRearmGeneration,
  };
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
    repeatable: { actions: ["list"] },
    description:
      "List native subagents, or cancel a runId and its descendants. Never loop-poll list; check status only on demand, debug, or intervention. Follow each spawn's accepted completion mode.",
    execute: async (_toolCallId, args, signal) => {
      const params = args as Record<string, unknown>;
      const action = readToolStringParam(params, "action") ?? "list";
      const metadata = readMetadataSelection(action, params);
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
          if (metadata) {
            signal?.throwIfAborted();
            const current = controllerRead.read();
            const run =
              opts.agentSessionKey?.trim() &&
              current.controllerSessionKey === controller.controllerSessionKey &&
              current.controllerAgentId === controller.controllerAgentId &&
              projectSubagentCorrelation({
                view: readContext.list.view,
                sessionKey: current.callerSessionKey,
                agentId: current.controllerAgentId,
                config: cfg,
                ...metadata,
              });
            return jsonResult(
              run ? { status: "ok", action, run } : { status: "unavailable", action },
            );
          }
          const list = buildSubagentList({
            context: readContext.list,
            sessionEntries: await readSubagentListSessionEntries(cfg, readContext.list),
          });
          const pending = readContext.pendingResults;
          return jsonResult({
            status: "ok",
            action,
            requesterSessionKey: controller.controllerSessionKey,
            callerSessionKey: controller.callerSessionKey,
            callerIsSubagent: controller.callerIsSubagent,
            total: list.total,
            ...pending?.counts,
            active: list.active.map(({ line: _line, ...view }) => view),
            recent: list.recent.map(({ line: _line, ...view }) => view),
            text: pending ? `${list.text}\n\n${pending.note}` : list.text,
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
  return tool;
}
