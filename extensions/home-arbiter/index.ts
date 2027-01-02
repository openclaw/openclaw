import { definePluginEntry, type OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { HomeTaskArbiter, type TaskEvidence, type TaskIntent } from "./src/arbiter.js";

function readString(params: Record<string, unknown>, name: string): string {
  const value = params[name];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

function readIntent(value: unknown): TaskIntent | undefined {
  return value === "continue" || value === "new_task" || value === "status" || value === "unknown"
    ? value
    : undefined;
}

function readEvidence(params: Record<string, unknown>): TaskEvidence {
  const checks = params.checks;
  if (!Array.isArray(checks) || checks.some((item) => typeof item !== "string")) {
    throw new Error("checks must be an array of strings");
  }
  return {
    id: readString(params, "evidenceId"),
    kind: "completion",
    observedAt: typeof params.observedAt === "number" ? params.observedAt : Date.now(),
    checks,
    verified: params.verified === true,
    source: "gateway",
  };
}

export default definePluginEntry({
  id: "home-arbiter",
  name: "Home Task Arbiter",
  description: "Deterministic task routing, idempotent dispatch, and evidence-backed settlement.",
  register(api: OpenClawPluginApi) {
    const arbiter = new HomeTaskArbiter();
    api.registerGatewayMethod(
      "home.task.request",
      ({ params, respond }) => {
        try {
          respond(
            true,
            arbiter.request({
              requestId: readString(params, "requestId"),
              ownerId: readString(params, "ownerId"),
              objective: readString(params, "objective"),
              scope: readString(params, "scope"),
              nextAction: readString(params, "nextAction"),
              existingTaskId:
                typeof params.existingTaskId === "string" ? params.existingTaskId : undefined,
              existingTaskChat:
                typeof params.existingTaskChat === "string" ? params.existingTaskChat : undefined,
              intent: readIntent(params.intent),
              now: typeof params.now === "number" ? params.now : undefined,
            }),
          );
        } catch (error) {
          respond(false, undefined, { code: "HOME_TASK_REJECTED", message: String(error) });
        }
      },
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "home.task.settle",
      ({ params, respond }) => {
        try {
          respond(true, arbiter.settle(readString(params, "taskId"), readEvidence(params)));
        } catch (error) {
          respond(false, undefined, { code: "HOME_TASK_NOT_COMPLETE", message: String(error) });
        }
      },
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "home.task.reconcile",
      ({ params, respond }) => {
        try {
          const outcome = params.outcome;
          if (outcome !== "started" && outcome !== "not_started" && outcome !== "unknown") {
            throw new Error("outcome must be started, not_started or unknown");
          }
          respond(true, arbiter.reconcileDispatch(readString(params, "requestId"), outcome));
        } catch (error) {
          respond(false, undefined, {
            code: "HOME_TASK_RECONCILE_REJECTED",
            message: String(error),
          });
        }
      },
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "home.task.replace",
      ({ params, respond }) => {
        try {
          respond(
            true,
            arbiter.replace(
              readString(params, "oldTaskId"),
              readString(params, "newTaskId"),
              readString(params, "ownerId"),
            ),
          );
        } catch (error) {
          respond(false, undefined, {
            code: "HOME_TASK_REPLACEMENT_REJECTED",
            message: String(error),
          });
        }
      },
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "home.task.bind_chat",
      ({ params, respond }) => {
        try {
          respond(
            true,
            arbiter.bindTaskChat(readString(params, "taskId"), readString(params, "taskChat")),
          );
        } catch (error) {
          respond(false, undefined, { code: "HOME_TASK_CHAT_REJECTED", message: String(error) });
        }
      },
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "home.task.snapshot",
      ({ respond }) => {
        respond(true, arbiter.snapshot());
      },
      { scope: "operator.read" },
    );
    api.registerGatewayMethod(
      "home.task.scorecard",
      ({ respond }) => {
        respond(true, arbiter.scorecard());
      },
      { scope: "operator.read" },
    );
    api.on("before_agent_run", async (event, ctx) => {
      const match = /^\s*\[\[home-task:([^\]]+)\]\]/u.exec(event.prompt);
      if (!match) {
        return undefined;
      }
      const taskId = match[1]?.trim();
      const task = taskId
        ? arbiter.snapshot().tasks.find((item) => item.taskId === taskId)
        : undefined;
      const active =
        task &&
        (task.state === "requested" ||
          task.state === "queued" ||
          task.state === "working" ||
          task.state === "waiting");
      const bound =
        task &&
        active &&
        Boolean(task.taskChat) &&
        ctx.sessionKey === task.taskChat &&
        ctx.senderId === task.ownerId;
      if (!task || !active || !bound) {
        return {
          outcome: "block" as const,
          reason: "home task binding is missing or terminal",
          category: "home-task-arbiter",
        };
      }
      if (ctx.runId) {
        api.runContext.setRunContext({
          runId: ctx.runId,
          namespace: "home-arbiter",
          value: { taskId },
        });
      }
      return { outcome: "pass" as const };
    });
    api.on("agent_end", async (event, ctx) => {
      if (event.success) {
        api.logger.debug?.(
          `home-arbiter observed run completion: ${ctx.runId ?? event.runId ?? "unknown"}`,
        );
      }
    });
  },
});
