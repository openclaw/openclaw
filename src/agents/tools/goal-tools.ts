import { Type } from "typebox";
import {
  bindCreatedGoalContinuation,
  releaseCompletedGoalContinuation,
} from "../../auto-reply/reply/goal-continuation-return.js";
import { armGoalWaitForSession } from "../../auto-reply/reply/goal-wait.js";
import {
  isGoalVerificationEnabled,
  resolveGoalCompletionGate,
} from "../../config/sessions/goal-verification-gate.js";
import {
  GOAL_WAIT_MAX_SECONDS,
  parseGoalWaitDuration,
  resolveGoalWaitRequest,
  resolveGoalWaitSettings,
  resolveGoalWaitTexts,
} from "../../config/sessions/goal-wait-config.js";
import { SessionGoalTransitionError } from "../../config/sessions/goals-transitions.js";
import {
  createSessionGoal,
  getSessionGoal,
  MODEL_UPDATABLE_SESSION_GOAL_STATUSES,
  setSessionGoalWait,
  updateSessionGoalStatus,
} from "../../config/sessions/goals.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import { isGoalWaitInvocationEligible, type GoalWaitInvocation } from "../goal-wait-invocation.js";
import { stringEnum } from "../schema/typebox.js";
import { isSubagentEnvelopeSession } from "../subagents/spawn/subagent-capabilities.js";
import {
  type AnyAgentTool,
  ToolInputError,
  jsonResult,
  readPositiveIntegerParam,
  readToolStringParam,
} from "./common.js";

type GoalToolOptions = {
  runId?: string;
  agentSessionKey?: string;
  runSessionKey?: string;
  sessionAgentId?: string;
  config?: OpenClawConfig;
  /**
   * Host classification of the run that assembled this tool surface. Absent
   * means the adapter supplied no trustworthy invocation facts, which is
   * refused exactly like a run the host classified as ineligible.
   */
  goalWaitInvocation?: GoalWaitInvocation;
};

const GetGoalToolSchema = Type.Object({});

/**
 * The `create_goal` schema, including the verification opt-in. The parameter is
 * offered only while the global verification switch is on, so with the gate off
 * the tool surface advertises no inert parameter. Both variants are built once
 * and reused, so tool construction stays schema-identical across turns.
 */
let createGoalSchemaWithVerification: ReturnType<typeof Type.Object> | undefined;
let createGoalSchemaWithoutVerification: ReturnType<typeof Type.Object> | undefined;

function resolveCreateGoalToolSchema(verificationEnabled: boolean) {
  if (verificationEnabled) {
    createGoalSchemaWithVerification ??= Type.Object({
      objective: Type.String({
        description: "Concrete objective; explicit request only.",
      }),
      token_budget: Type.Optional(
        Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], {
          description: "Positive token budget. Omit or pass null unless explicitly requested.",
        }),
      ),
      verify_completion: Type.Optional(
        Type.Union([Type.Boolean(), Type.Null()], {
          description:
            "Opt this goal into adversarial completion verification when the operator asks for it. Omit otherwise.",
        }),
      ),
    });
    return createGoalSchemaWithVerification;
  }
  createGoalSchemaWithoutVerification ??= Type.Object({
    objective: Type.String({
      description: "Concrete objective; explicit request only.",
    }),
    token_budget: Type.Optional(
      Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], {
        description: "Positive token budget. Omit or pass null unless explicitly requested.",
      }),
    ),
  });
  return createGoalSchemaWithoutVerification;
}

const UpdateGoalToolSchema = Type.Object({
  status: stringEnum(MODEL_UPDATABLE_SESSION_GOAL_STATUSES, {
    description: "complete | blocked.",
  }),
  note: Type.Optional(Type.String({ description: "Short status note." })),
});

function resolveGoalSessionScope(options: GoalToolOptions) {
  const sessionKey = options.runSessionKey?.trim() || options.agentSessionKey?.trim();
  if (!sessionKey) {
    throw new ToolInputError("session key required");
  }
  const parsedSessionAgentId = parseAgentSessionKey(sessionKey)?.agentId;
  const parsedAgentSessionAgentId = parseAgentSessionKey(options.agentSessionKey)?.agentId;
  // Prefer the run session's agent id; fall back to the agent session for legacy tool contexts.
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
        ...(snapshot.goal && snapshot.goal.status !== "active"
          ? {
              nextAction:
                "This goal is not being pursued automatically. Continue work authorized by the current user request within its actual permissions; Goal Resume is not a prerequisite for this turn. Do not resume the goal merely to execute this turn. Do not open a blocking question for Goal Resume: native session controls may require this run to finish first.",
            }
          : {}),
      });
    },
  };
}

export function createCreateGoalTool(options: GoalToolOptions): AnyAgentTool {
  const verificationEnabled = options.config ? isGoalVerificationEnabled(options.config) : false;
  return {
    label: "Create Goal",
    name: "create_goal",
    displaySummary: "Create a thread goal",
    description:
      "Create a goal only when explicitly requested by the user or system instructions. Set a positive token_budget only when a budget is explicitly requested; otherwise omit it or pass null. A completed goal is replaced with a fresh active goal and fresh accounting. Fails if an unfinished goal exists; do not complete or clear unfinished work to replace it.",
    parameters: resolveCreateGoalToolSchema(verificationEnabled),
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const objective = readToolStringParam(params, "objective", { required: true });
      const tokenBudget = readPositiveIntegerParam(params, "token_budget", {
        message: "token_budget must be a positive integer",
      });
      const scope = resolveGoalSessionScope(options);
      const goal = await createSessionGoal({
        ...scope,
        actor: { type: "agent", id: scope.sessionKey },
        objective,
        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
        // Only a literal true opts in; the flag is captured at creation and is
        // never widened by a later global switch.
        ...(params.verify_completion === true ? { verifyCompletion: true } : {}),
      });
      bindCreatedGoalContinuation({ ...scope, runId: options.runId, goalId: goal.id });
      return jsonResult({ status: "created", goal });
    },
  };
}

const GoalWaitToolSchema = Type.Object({
  until: Type.Optional(
    Type.String({
      description:
        "Absolute deadline, ISO-8601 with a UTC offset (for example 2026-12-12T18:00:00+01:00). Pass exactly one of until or seconds.",
    }),
  ),
  seconds: Type.Optional(
    Type.Union([Type.Integer({ minimum: 1, maximum: GOAL_WAIT_MAX_SECONDS }), Type.Null()], {
      description:
        "Relative deadline in seconds (positive integer, at most 86400). Pass exactly one of until or seconds.",
    }),
  ),
  reason: Type.String({
    description: "Why you are waiting; 1..200 characters on a single line.",
  }),
  expect: Type.Optional(
    Type.String({
      description:
        "The external condition being awaited (at most 200 characters); echoed back to you on the wake.",
    }),
  ),
  max_wait: Type.Optional(
    Type.String({
      description:
        'Ceiling for this wait as a duration such as "4h" or "30m"; the wait is clamped to it, to the configured default, and to a 24h hard cap.',
    }),
  ),
});

/**
 * A wait belongs to an eligible invocation on the session that owns the goal: the
 * host classification says the run is a top-level conversation turn, and the
 * session key plus stored entry say it is neither a cron run nor a subagent
 * envelope. Both facts are required and both are checked before any state
 * change (no wait, no timer, no budget), so a caller never stores a wait that
 * its own run cannot serve.
 *
 * The classification is the primary gate: an in-session automation runs under
 * its conversation's own key, so key shape alone cannot decide eligibility. The
 * key-shape check stays as an independent second gate so a misclassified or
 * unclassified adapter cannot widen the tool by omitting the classification.
 */
export const GOAL_WAIT_UNWAKEABLE_RUN_REFUSAL =
  "goal_wait requires an eligible invocation: only a top-level conversation turn on the session that owns the goal may wait. Scheduler admissions, cron runs, scheduled-origin successors and every spawned subagent run are not eligible, and neither is a run the host cannot classify. Do not wait here - report the external condition to the session that owns the goal; that session can wait.";

/**
 * Whether this session can take the wake that a stored wait would arm.
 *
 * The rule is the dispatcher's own classification, not a second notion of
 * "session": refused are cron runs and *every* subagent-envelope session -
 * hidden, nested, incognito, a visible spawn and a child with an active binding
 * alike. Today the classification is key-shaped: an in-session automation that
 * runs under its conversation's own key is not yet distinguished here, which is
 * a known gap recorded in the ADR. Only a top-level session that owns the goal
 * may wait.
 */
async function canTakeGoalWaitWake(params: {
  sessionKey: string;
  agentId: string;
  storePath: string;
  cfg: OpenClawConfig;
}): Promise<boolean> {
  const { sessionKey, cfg } = params;
  if (isCronRunSessionKey(sessionKey)) {
    return false;
  }
  // A visible spawn carries a dashboard key, and only the stored entry tells it
  // apart from an interactive dashboard session: this is the dispatcher's own
  // entry read (session-event-target uses the same helper), and the classifier
  // needs the entry for exactly that key shape.
  const entry = await readSessionEntryReadOnlyInWorker({
    sessionKey,
    agentId: params.agentId,
    storePath: params.storePath,
  });
  return !isSubagentEnvelopeSession(sessionKey, { cfg, entry });
}

/**
 * The explicit, durable wait. Waiting is a deliberate choice, never a way to
 * dodge a blocker: the goal stays active, one wake is queued when the deadline
 * passes (and retried while the queue refuses it), and the waits are counted and
 * budgeted per goal.
 */
export function createGoalWaitTool(options: GoalToolOptions): AnyAgentTool {
  return {
    label: "Wait On Goal",
    name: "goal_wait",
    displaySummary: "Wait on purpose for an external condition",
    description:
      "Wait on purpose for an external condition instead of polling it. Use this when the goal's next step depends on something that changes outside the session (a deploy, CI, another system or person) and you have real grounds to expect it to change by a stated time. The goal stays active; automatic goal turns are suppressed until the deadline, and when it passes one wake is queued to resume you with the objective, your reason and what you expect - provided exactly one wait is stored and it is still the one this call armed; a wake the queue refuses stays stored and is retried. Then end your turn without further tool calls. Exactly one wait exists per goal: a second goal_wait is refused while one is stored, so clear it first (a user turn, update_goal, an operator pause or /goal resume clears it). Waits are counted and budgeted per goal: call it again only for a NEW reason with new evidence, and never to avoid making progress you can already make.",
    parameters: GoalWaitToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const scope = resolveGoalSessionScope(options);
      const settings = resolveGoalWaitSettings(options.config ?? {});
      if (!settings.enabled) {
        // Fails loudly instead of silently no-oping: with the switch off the tool
        // is not on the agent-facing surface, so reaching this is a caller error.
        return jsonResult({
          status: "error",
          error:
            "goal_wait is disabled: agents.defaults.experimental.goalWait is not true. No wait was stored.",
          nextAction: "Continue the goal normally; do not wait.",
        });
      }
      // Reachability is not enough: the invocation must be eligible and the
      // session must be able to take the wake. Both checks run before any state
      // change, so a refused run neither stores a wait nor arms a timer nor
      // spends wait budget.
      if (
        !isGoalWaitInvocationEligible(options.goalWaitInvocation) ||
        !(await canTakeGoalWaitWake({
          sessionKey: scope.sessionKey,
          agentId: scope.agentId,
          storePath: scope.storePath,
          cfg: options.config ?? {},
        }))
      ) {
        return jsonResult({
          status: "error",
          code: "goal-wait-unwakeable-run",
          error: GOAL_WAIT_UNWAKEABLE_RUN_REFUSAL,
          nextAction:
            "Do not retry goal_wait here. Report the external condition and end this run; the session that owns the goal can wait.",
        });
      }
      const reason = readToolStringParam(params, "reason", { required: true });
      const texts = resolveGoalWaitTexts({ reason, expect: params.expect });
      if (!texts.ok) {
        return jsonResult({ status: "error", error: texts.error });
      }
      const maxWaitMs = parseGoalWaitDuration(params.max_wait) ?? settings.defaultMaxWaitMs;
      const request = resolveGoalWaitRequest({
        until: params.until,
        seconds: params.seconds,
        now: Date.now(),
        maxWaitMs,
      });
      if (!request.ok) {
        return jsonResult({ status: "error", error: request.error });
      }
      const result = await setSessionGoalWait({
        ...scope,
        actor: { type: "agent", id: scope.sessionKey },
        untilMs: request.untilMs,
        kind: request.kind,
        reason: texts.reason,
        ...(texts.expect ? { expect: texts.expect } : {}),
        maxWaitCount: settings.maxWaitCount,
        maxTotalWaitMs: settings.maxTotalWaitMs,
      });
      if (result.status === "rejected") {
        return jsonResult({
          status: "error",
          error: result.error,
          code: result.code,
          ...(result.existingWait
            ? {
                existingWait: {
                  until: new Date(result.existingWait.untilMs).toISOString(),
                  reason: result.existingWait.reason,
                },
              }
            : {}),
          ...(result.attentionRecorded ? { attention: "wait-budget" as const } : {}),
          nextAction:
            result.code === "goal-wait-already-armed"
              ? "Exactly one wait exists per goal, so no second wait was stored. The standing wait names itself above: a user turn, update_goal, an operator /goal pause|complete|block or /goal resume clears it (and its own wake does, once it is delivered). Call goal_wait again only after that, and only for a NEW reason with new evidence."
              : "No wait was stored. Keep working on the goal now — do not wait, and do not retry goal_wait with the same reason.",
        });
      }
      const until = result.goal.wait?.untilMs ?? request.untilMs;
      armGoalWaitForSession({
        sessionKey: scope.sessionKey,
        storePath: scope.storePath,
        agentId: scope.agentId,
        untilMs: until,
        ...(result.goal.wait ? { setAtMs: result.goal.wait.setAtMs } : {}),
      });
      return jsonResult({
        status: "waiting",
        until: new Date(until).toISOString(),
        reason: texts.reason,
        waitCount: result.goal.waitCount ?? 0,
        totalWaitMs: result.goal.totalWaitMs ?? 0,
        nextAction:
          "End your turn now without further tool calls. The goal stays active and one wake is queued to resume it when the deadline passes, provided this is still the stored wait; a wake the queue refuses stays stored and is retried. Do not poll and do not busy-loop.",
      });
    },
  };
}

export function createUpdateGoalTool(options: GoalToolOptions): AnyAgentTool {
  return {
    label: "Update Goal",
    name: "update_goal",
    displaySummary: "Complete or block a thread goal",
    description:
      "Mark the session goal complete only when the full objective is verified and no required work remains. Keep working while you can make meaningful progress within the session's authorization. Mark the goal blocked immediately when a confirmed authorization limit prevents a required action and no meaningful authorized work remains. A failed capability check alone leaves authorization for the required action unknown. Follow the normal approval flow while an approval is pending. For other blockers, wait until the same blocker recurs on at least three consecutive goal turns and no meaningful progress is possible without user input or an external change. Count those turns from the most recent resume. Difficulty, incomplete work, or a nearly exhausted budget do not justify completion or blocking. After updating the goal, give the requested visible final response. If blocked, explain what would unblock the goal.",
    parameters: UpdateGoalToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const requestedStatus = readToolStringParam(params, "status", { required: true });
      const status = MODEL_UPDATABLE_SESSION_GOAL_STATUSES.find(
        (candidate) => candidate === requestedStatus,
      );
      if (status === undefined) {
        throw new ToolInputError(
          `status must be one of ${MODEL_UPDATABLE_SESSION_GOAL_STATUSES.join(", ")}`,
        );
      }
      const note = readToolStringParam(params, "note");
      const scope = resolveGoalSessionScope(options);
      try {
        // The global switch is checked before the read: with the gate off this
        // path performs no I/O at all, so the default-off behavior is unchanged.
        if (status === "complete" && options.config && isGoalVerificationEnabled(options.config)) {
          // Adversarial completion verification (opt-in): completion is refused
          // unless a passing verdict exists for the goal's current state.
          const snapshot = await getSessionGoal({ ...scope, persist: false });
          const gate = resolveGoalCompletionGate({
            cfg: options.config,
            goal: snapshot.goal,
          });
          if (gate.refusal) {
            return jsonResult({
              status: "refused",
              reason: gate.refusal.outcome,
              missingPoints: gate.refusal.missingPoints,
              error: gate.refusal.message,
              nextAction:
                "The goal stays active and incomplete. Do not retry update_goal; address the listed points or keep working, and state completion again when the verifier can pass.",
            });
          }
        }
        const goal = await updateSessionGoalStatus({
          ...scope,
          actor: { type: "agent", id: scope.sessionKey },
          status,
          ...(note ? { note } : {}),
        });
        if (goal.status === "complete") {
          releaseCompletedGoalContinuation({ ...scope, runId: options.runId, goalId: goal.id });
        }
        return jsonResult({
          status: "updated",
          goal,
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
