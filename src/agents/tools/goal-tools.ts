import { Type } from "typebox";
import { hasQueuedGoalTurn, recordGoalStarter } from "../../auto-reply/reply/goal-continuation.js";
import {
  SessionGoalTransitionError,
  projectSessionGoal,
} from "../../config/sessions/goals-transitions.js";
import {
  clearSessionGoal,
  createSessionGoal,
  getSessionGoal,
  updateSessionGoalStatus,
} from "../../config/sessions/goals.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionGoal } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import {
  GOAL_CONTINUATION_SOURCE_TOOL,
  type InputProvenance,
} from "../../sessions/input-provenance.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { stringEnum } from "../schema/typebox.js";
import { markToolExecutionRefused } from "../tool-effect-receipt.js";
import {
  type AnyAgentTool,
  ToolInputError,
  jsonResult,
  readPositiveIntegerParam,
  readToolStringParam,
} from "./common.js";

type GoalToolOptions = {
  sessionId?: string;
  inputProvenance?: InputProvenance;
  agentSessionKey?: string;
  runSessionKey?: string;
  sessionAgentId?: string;
  config?: OpenClawConfig;
  goalContinuationUnavailable?: true;
  pluginExecutionAuthority?: AdmittedRunOperatorAuthority;
};

const GetGoalToolSchema = Type.Object({});

const CreateGoalToolSchema = Type.Object({
  objective: Type.String({
    description: "Concrete objective; explicit request only.",
  }),
  token_budget: Type.Optional(
    Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], {
      description: "Positive token budget. Omit or pass null unless explicitly requested.",
    }),
  ),
});

const goalUpdates = ["complete", "blocked", "resume", "clear"] as const;
const UpdateGoalToolSchema = Type.Object({
  status: stringEnum(goalUpdates),
  goal_id: Type.Optional(
    Type.String({ description: "Current goal ID. Required for resume and clear." }),
  ),
  note: Type.Optional(Type.String({ description: "Short status note." })),
});

function resolveGoalSessionScope(options: GoalToolOptions) {
  const sessionKey = options.runSessionKey?.trim() || options.agentSessionKey?.trim();
  if (!sessionKey) {
    throw new ToolInputError("session key required");
  }
  const parsedSessionAgentId = parseAgentSessionKey(sessionKey)?.agentId;
  const parsedAgentSessionAgentId = parseAgentSessionKey(options.agentSessionKey)?.agentId;
  const agentId = normalizeAgentId(
    parsedSessionAgentId ?? parsedAgentSessionAgentId ?? options.sessionAgentId,
  );
  return {
    sessionKey,
    agentId,
    storePath: resolveSessionStorePathCore(options.config?.session?.store, {
      agentId,
    }),
  };
}

const GOAL_RUNTIME_REFUSAL = "runtime_cannot_pursue_goals";

async function refuseGoalActivationOnUnsupportedRuntime(
  options: GoalToolOptions,
  scope: ReturnType<typeof resolveGoalSessionScope>,
  toolName: "create_goal" | "update_goal",
) {
  // The executing runtime's capability is the authoritative admission fact.
  // External agent runtimes route every turn through the host tool loopback,
  // which sets goalContinuationUnavailable on the grant; built-in execution
  // leaves it unset and always pursues goals. The saved entry.agentHarnessId
  // records the last turn's runtime, not the one running now, so reading it
  // here would refuse a goal on the first supported turn after a chat switches
  // off an external harness. It is read only to label the refusal.
  if (options.goalContinuationUnavailable !== true) {
    return undefined;
  }
  const entry = await readSessionEntryReadOnlyInWorker({
    sessionKey: scope.sessionKey,
    storePath: scope.storePath,
  });
  return markToolExecutionRefused(
    jsonResult({
      status: "refused",
      reason: GOAL_RUNTIME_REFUSAL,
      ...(entry?.agentHarnessId ? { runtime: entry.agentHarnessId } : {}),
      error:
        "This session's runtime does not start automatic goal turns, so a goal here would never be pursued.",
      nextAction: `Do not retry ${toolName}. Tell the user that goals are unavailable on this runtime, then continue the requested work within this turn.`,
    }),
    { kind: "gated", reason: GOAL_RUNTIME_REFUSAL },
  );
}

export function createGetGoalTool(options: GoalToolOptions): AnyAgentTool {
  return {
    label: "Get Goal",
    name: "get_goal",
    displaySummary: "Get the current thread goal",
    description:
      "Get the current session goal, including its full objective, status, token usage, and optional budget. Inactive goal status stops automatic pursuit, not work authorized by the current user request; do not require Goal Resume before continuing that work within its actual permissions.",
    parameters: GetGoalToolSchema,
    execute: async () => {
      const snapshot = await getSessionGoal({
        ...resolveGoalSessionScope(options),
        persist: false,
      });
      return jsonResult({
        ...snapshot,
        ...(snapshot.goal ? { goal: projectSessionGoal(snapshot.goal) } : {}),
        ...(snapshot.goal && snapshot.goal.status !== "active"
          ? {
              nextAction:
                "This goal is not being pursued automatically. Continue work authorized by the current user request within its actual permissions; Goal Resume is not a prerequisite for this turn. Resume or clear it only if explicitly requested, using the goal ID above.",
            }
          : {}),
      });
    },
  };
}

export function createCreateGoalTool(options: GoalToolOptions): AnyAgentTool {
  return {
    label: "Create Goal",
    name: "create_goal",
    displaySummary: "Create a thread goal",
    description:
      "Create a goal only when explicitly requested by the user or system instructions. Set a positive token_budget only when a budget is explicitly requested; otherwise omit it or pass null. A completed goal is replaced with a fresh active goal and fresh accounting. Fails if an unfinished goal exists; clear it only on explicit request, never mark it complete just to replace it.",
    parameters: CreateGoalToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const objective = readToolStringParam(params, "objective", { required: true });
      const tokenBudget = readPositiveIntegerParam(params, "token_budget", {
        message: "token_budget must be a positive integer",
      });
      const scope = resolveGoalSessionScope(options);
      const refusal = await refuseGoalActivationOnUnsupportedRuntime(options, scope, "create_goal");
      if (refusal) {
        return refusal;
      }
      const goal = await createSessionGoal({
        ...scope,
        actor: { type: "agent", id: scope.sessionKey },
        objective,
        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
      });
      recordGoalStarter(
        { sessionKey: scope.sessionKey, goalId: goal.id },
        options.pluginExecutionAuthority,
      );
      return jsonResult({ status: "created", goal: projectSessionGoal(goal) });
    },
  };
}

export function createUpdateGoalTool(options: GoalToolOptions): AnyAgentTool {
  let priorAgentGoalUpdate: Pick<SessionGoal, "id" | "updatedAt"> | undefined;
  return {
    label: "Update Goal",
    name: "update_goal",
    displaySummary: "Complete, block, resume, or clear the current goal",
    description:
      "Mark the session goal complete only when the full objective is verified and no required work remains. Keep working while you can make meaningful progress within the session's authorization. Mark the goal blocked immediately when a confirmed authorization limit prevents a required action and no meaningful authorized work remains. A failed capability check alone leaves authorization for the required action unknown. Follow the normal approval flow while an approval is pending. For other blockers, wait until the same blocker recurs on at least three consecutive goal turns and no meaningful progress is possible without user input or an external change. Count those turns from the most recent resume. Resume the same goal or clear it without marking it complete only on explicit user request. Asking to do other work does not authorize either action. If the intended action is unclear, ask and leave the goal unchanged until the user confirms. Resume renews an exhausted budget; it does not start a parallel run. Difficulty, incomplete work, or a nearly exhausted budget do not justify completion or blocking. After updating the goal, give the requested visible final response. If blocked, explain what would unblock the goal.",
    parameters: UpdateGoalToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const requestedStatus = readToolStringParam(params, "status", { required: true });
      const status = goalUpdates.find((candidate) => candidate === requestedStatus);
      if (status === undefined) {
        throw new ToolInputError(`status must be one of ${goalUpdates.join(", ")}`);
      }
      const note = readToolStringParam(params, "note");
      const scope = resolveGoalSessionScope(options);
      if (status === "resume") {
        const refusal = await refuseGoalActivationOnUnsupportedRuntime(
          options,
          scope,
          "update_goal",
        );
        if (refusal) {
          return refusal;
        }
      }
      const mutation = {
        ...scope,
        actor: { type: "agent" as const, id: scope.sessionKey },
        priorAgentGoalUpdate,
      };
      try {
        if (status === "clear") {
          const expectedGoalId = readToolStringParam(params, "goal_id", { required: true });
          const removed = await clearSessionGoal({ ...mutation, expectedGoalId });
          if (removed) {
            priorAgentGoalUpdate = undefined;
          }
          return jsonResult({ status: removed ? "cleared" : "missing" });
        }
        if (
          status === "complete" &&
          options.inputProvenance?.kind === "internal_system" &&
          options.inputProvenance.sourceTool === GOAL_CONTINUATION_SOURCE_TOOL &&
          hasQueuedGoalTurn(
            "complete",
            scope.storePath,
            [scope.sessionKey, options.sessionId],
            scope.agentId,
          )
        ) {
          throw new SessionGoalTransitionError(
            "New input is waiting. Leave the goal active for the next turn.",
          );
        }
        const goal = await updateSessionGoalStatus({
          ...mutation,
          expectedGoalId: readToolStringParam(params, "goal_id", { required: status === "resume" }),
          status: status === "resume" ? "active" : status,
          ...(note ? { note } : {}),
        });
        priorAgentGoalUpdate = { id: goal.id, updatedAt: goal.updatedAt };
        return jsonResult({
          status: "updated",
          goal: projectSessionGoal(goal),
          nextAction:
            "Goal status was updated, but no reply was sent to the user. Continue this turn and provide the requested visible final response.",
        });
      } catch (err) {
        if (err instanceof SessionGoalTransitionError) {
          return jsonResult({
            status: "error",
            error: err.message,
            nextAction:
              "Do not retry update_goal. Call get_goal if you need the current goal, then continue this turn and provide your response to the user.",
          });
        }
        throw err;
      }
    },
  };
}
