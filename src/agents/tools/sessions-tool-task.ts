import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import {
  assertSessionEventSettingsCurrent,
  captureSessionEventTargetForHost,
  prepareSessionEventTargetForHost,
} from "../../auto-reply/reply/session-event-target.js";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { appendAssistantMessageToSessionTranscript } from "../../config/sessions/transcript.js";
import type { QuestionClientAuthorization } from "../../gateway/question-session-access.types.js";
import { getInProcessGatewayRequestContext } from "../../gateway/server-plugin-in-process-dispatch.js";
import { canApproveSessionRequest } from "../../gateway/session-communication-approval.js";
import {
  captureExecRequestOwners,
  execRequestAbortSignal,
  withExecRequestTurn,
} from "../../infra/exec-request-context.js";
import { isDashboardSessionKey } from "../../sessions/session-key-utils.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { assertAdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { registerActiveEmbeddedRunHumanInputWait } from "../embedded-agent-runner/run-state.js";
import { jsonResult, ToolAuthorizationError, ToolInputError } from "./common.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { parseSessionTask, prepareTaskStep, type PreparedStep } from "./session-task-steps.js";

const MAX_APPROVAL_MS = 15 * 60 * 1000;
type Session = { sessionKey: string; sessionId: string; agentId: string };
type Pending = {
  origin: Session;
  resumer?: Session;
  resume: () => void;
  revoke: () => void;
};
const tasks = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionTasks"),
  () => new WeakMap<object, Map<string, Pending>>(),
);

function matches(a: Session | undefined, b: Session) {
  return a?.agentId === b.agentId && a.sessionKey === b.sessionKey && a.sessionId === b.sessionId;
}

type Target = Awaited<ReturnType<typeof captureSessionEventTargetForHost>>;
async function bind(target: Target) {
  const { sessionId, lifecycleRevision, settings } = target;
  const lease = await prepareSessionEventTargetForHost(target);
  return {
    release: () => lease.release(),
    assertCurrent: () => {
      lease.assertCurrent();
      const current = lease.readSessionSettings();
      if (
        !current ||
        current.sessionId !== sessionId ||
        current.lifecycleRevision !== lifecycleRevision
      ) {
        throw new Error("Task conversation changed.");
      }
      assertSessionEventSettingsCurrent(settings, current);
    },
  };
}

export async function runSessionTask(
  options: {
    runId?: string;
    agentSessionKey?: string;
    agentSessionId?: string;
    requesterAgentIdOverride?: string;
  },
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
  assertVisible: (key: string) => Promise<void>,
) {
  const caller = getGatewayToolCallerIdentity();
  const source = caller?.operatorAuthority;
  const { agentSessionId: sessionId, runId } = options;
  const context = getInProcessGatewayRequestContext(caller?.gatewayContextResolver);
  const manager = context?.questionManager;
  const config = getRuntimeConfigSnapshot();
  if (
    !caller ||
    !context ||
    !manager ||
    !config ||
    caller.readOnly ||
    !caller.assertToolAllowed ||
    !sessionId ||
    !runId ||
    caller.operationalRunInstance?.runId !== runId ||
    !isDashboardSessionKey(caller.sessionKey) ||
    caller.sessionKey !== options.agentSessionKey ||
    caller.agentId !== options.requesterAgentIdOverride ||
    config.gateway?.auth?.mode === "none"
  ) {
    throw new ToolAuthorizationError("Task requires a live Control UI dashboard session.");
  }
  signal?.throwIfAborted();
  caller.assertToolAllowed("sessions");
  caller.receiptAuthority?.();
  for (const active of caller.approvalSignals ?? []) {
    active.throwIfAborted();
  }
  const { sessionKey, agentId } = caller;
  const origin = { agentId, sessionKey, sessionId };
  const identity = { ...origin, runId };
  const pending = tasks.get(manager) ?? new Map<string, Pending>();
  tasks.set(manager, pending);
  if (args.action === "resume_task" || args.action === "revoke_task") {
    const { taskId } = args;
    if (
      typeof taskId !== "string" ||
      !taskId ||
      Object.keys(args).some((key) => key !== "action" && key !== "taskId")
    ) {
      throw new ToolInputError("Supply only the action and taskId.");
    }
    if (args.action === "resume_task") {
      const task = pending.get(taskId);
      if (!task || !matches(task.resumer, origin)) {
        throw new ToolAuthorizationError("No pending task for this session.");
      }
      task.resume();
      return jsonResult({ status: "accepted", taskId });
    }
  }
  if (
    !source ||
    !source.grant.owner ||
    source.profileId !== GATEWAY_OWNER_PROFILE_ID ||
    !source.scopes.includes("operator.admin") ||
    source.participationCeiling ||
    source.originStartGrant ||
    caller.requesterOrigin?.delegatedCreatorProfileId !== undefined ||
    caller.requesterOrigin?.sessionKey !== sessionKey ||
    caller.requesterOrigin.operatorProfileId !== source.profileId
  ) {
    throw new ToolAuthorizationError(
      "Ask the signed-in Gateway owner in a new Control UI conversation with admin access.",
    );
  }
  assertAdmittedRunOperatorAuthority(source);
  if (args.action === "revoke_task" && typeof args.taskId === "string") {
    const task = pending.get(args.taskId);
    if (!task || !matches(task.origin, origin)) {
      throw new ToolAuthorizationError("No pending task for this session.");
    }
    task.revoke();
    return jsonResult({ status: "revoked", taskId: args.taskId });
  }
  const owners = captureExecRequestOwners({ runId, sessionId });
  if (!owners?.length || args.action !== "delegate") {
    throw new ToolAuthorizationError("Task requires the originating owner turn.");
  }
  const { plan, delayMs, timeoutMs, resumer } = parseSessionTask(args);
  const checkPolicy = caller.assertToolAllowed;
  for (const step of plan) {
    checkPolicy(step.action === "check_node" ? "nodes" : "plugins");
  }
  const controller = new AbortController();
  const steps: PreparedStep[] = [];
  const release = () => {
    for (const { request } of steps) {
      request.release();
    }
  };
  const stop = execRequestAbortSignal(owners, controller.signal) ?? controller.signal;
  const approvalSignal = AbortSignal.any([
    stop,
    ...(signal ? [signal] : []),
    ...(caller.approvalSignals ?? []),
  ]);
  const assertPreparing = () => {
    approvalSignal.throwIfAborted();
    caller.receiptAuthority?.();
    assertAdmittedRunOperatorAuthority(source);
    if (config !== getRuntimeConfigSnapshot()) {
      throw new Error("Gateway configuration changed.");
    }
  };
  try {
    if (resumer) {
      await assertVisible(resumer.sessionKey);
    }
    for (const step of plan) {
      assertPreparing();
      const prepared = await prepareTaskStep(step, {
        agentId,
        sessionKey,
        config,
        signal: approvalSignal,
        timeoutMs,
        assertCurrent: assertPreparing,
      });
      steps.push(prepared);
      if (prepared.request.operatorAuthority?.profileId !== source.profileId) {
        throw new ToolAuthorizationError("Task owner changed.");
      }
    }
    const lifetime = AbortSignal.any([stop, ...steps.map((step) => step.request.signal)]);
    const assertCurrent = () => {
      lifetime.throwIfAborted();
      for (const { request } of steps) {
        request.assertCurrent();
      }
      if (config !== getRuntimeConfigSnapshot()) {
        throw new Error("Gateway configuration changed.");
      }
    };
    const capture = (key: string) =>
      captureSessionEventTargetForHost(agentId, key, {
        operatorAuthority: steps[0]?.request.operatorAuthority,
        assertCurrent,
      });
    const target = await capture(sessionKey);
    const { storePath, lifecycleRevision } = target;
    if (!storePath || target.sessionId !== sessionId || target.sessionKey !== sessionKey) {
      throw new ToolAuthorizationError("The requesting conversation changed.");
    }
    const receiver = resumer ? await capture(resumer.sessionKey) : undefined;
    if (
      resumer &&
      (!receiver ||
        receiver.sessionId !== resumer.sessionId ||
        receiver.sessionKey !== resumer.sessionKey ||
        receiver.agentId !== agentId ||
        receiver.storePath !== storePath)
    ) {
      throw new ToolAuthorizationError("The resuming conversation changed.");
    }
    const trigger = resumer
      ? `Any turn in ${resumer.sessionKey} (session ${resumer.sessionId}) can trigger it`
      : `Run automatically after ${delayMs} ms`;
    const scope = steps.map((step, i) => `${i + 1}. ${step.description}`).join("; ");
    assertPreparing();
    assertCurrent();
    const authorizeClient: QuestionClientAuthorization = (client, current) =>
      Boolean(
        canApproveSessionRequest(client, context) &&
        client.internal?.controlUiAdmin &&
        client.connect.scopes?.includes("operator.admin") &&
        client.connId &&
        !client.connectionSignal?.aborted &&
        client.authenticatedUserProfile?.profileId === GATEWAY_OWNER_PROFILE_ID &&
        (current === undefined ||
          (current?.agentId === agentId &&
            current.canonicalKey === sessionKey &&
            current.entry.sessionId === sessionId &&
            current.entry.lifecycleRevision === lifecycleRevision)),
      );
    if (pending.size >= 128) {
      throw new Error("Task capacity unavailable. Try again later.");
    }
    const question = manager.request({
      agentId,
      sessionKey,
      runId,
      requesterRun: caller.operationalRunInstance,
      requesterLifetime: { signal: approvalSignal, release: () => {} },
      timeoutMs: Math.min(timeoutMs, MAX_APPROVAL_MS),
      registerHumanInputWait: caller.approvalAuthority
        ? (wait) => registerActiveEmbeddedRunHumanInputWait(caller.approvalAuthority!, wait)
        : undefined,
      authorizeClient,
      questions: [
        {
          questionId: "task",
          header: "Task",
          question: `Allow this task once? ${trigger}. Stop on first failed step. ${scope}. Result only in this chat. Expires ${timeoutMs} ms after approval. /stop here cancels pending work, not completed effects.`,
          options: [{ label: "Allow once" }, { label: "Deny" }],
          multiSelect: false,
          isOther: false,
          isSecret: false,
        },
      ],
      onResolved: (event) =>
        context.broadcast("question.resolved", event, { questionRecipient: authorizeClient }),
    });
    const taskId = question.id;
    let answer;
    try {
      context.broadcast("question.requested", question, {
        questionRecipient: authorizeClient,
        questionPending: () => manager.isPending(question),
      });
      answer = await manager.waitAnswer(taskId);
    } finally {
      if (manager.isPending(question)) {
        manager.cancel(taskId, "task-cancelled");
      }
    }
    approvalSignal.throwIfAborted();
    caller.receiptAuthority?.();
    assertCurrent();
    if (
      answer.status !== "answered" ||
      answer.answers.answers.task?.length !== 1 ||
      answer.answers.answers.task[0] !== "Allow once"
    ) {
      throw new ToolAuthorizationError("Task was not approved.");
    }
    assertPreparing();
    for (const step of plan) {
      checkPolicy(step.action === "check_node" ? "nodes" : "plugins");
    }
    const approved = Date.now();
    const expiresAt = approved + timeoutMs;
    const deadline = new AbortController();
    const execution = AbortSignal.any([deadline.signal, lifetime]);
    const wake = createDeferredCore();
    let claimed = false;
    const assertLive = () => {
      assertCurrent();
      if (execution.aborted || Date.now() < approved || Date.now() >= expiresAt) {
        throw new Error("Task expired.");
      }
    };
    const resume = () => {
      assertLive();
      if (claimed) {
        throw new ToolAuthorizationError("Task already claimed.");
      }
      claimed = true;
      wake.resolve();
    };
    const audit = (event: string) => context.logGateway.info(`Session task ${taskId}: ${event}`);
    const task: Pending = {
      origin,
      resumer: resumer ? { ...resumer, agentId } : undefined,
      resume,
      revoke: () => {
        pending.delete(taskId);
        audit("revoked");
        controller.abort();
      },
    };
    if (pending.size >= 128 || pending.has(taskId)) {
      throw new Error("Task capacity unavailable. Try again later.");
    }
    pending.set(taskId, task);
    audit("approved");
    const run = async () => {
      const cancel = () => wake.resolve();
      execution.addEventListener("abort", cancel, { once: true });
      const expiry = setTimeout(() => deadline.abort(), timeoutMs);
      const timer =
        delayMs === undefined
          ? undefined
          : setTimeout(() => {
              claimed = true;
              wake.resolve();
            }, delayMs);
      try {
        assertLive();
        await wake.promise;
        assertCurrent();
        const destination = await bind(target);
        try {
          const assertDelivery = () => {
            assertCurrent();
            destination.assertCurrent();
          };
          const results: string[] = [];
          let dispatched = false;
          let peer: Awaited<ReturnType<typeof bind>> | undefined;
          try {
            assertLive();
            if (!claimed) {
              throw new Error("Task trigger unavailable.");
            }
            peer = receiver ? await bind(receiver) : undefined;
            const assertBound = () => {
              assertLive();
              destination.assertCurrent();
              peer?.assertCurrent();
            };
            assertBound();
            audit(resumer ? "resumed by authorized session" : "timer fired");
            for (const [index, step] of steps.entries()) {
              assertBound();
              audit(`step ${index + 1} dispatched`);
              dispatched = true;
              const result = await step.execute({ assertCurrent: assertBound, signal: execution });
              audit(`step ${index + 1} ${result.ok ? "succeeded" : "failed or unconfirmed"}`);
              results.push(result.text);
              dispatched = false;
              if (!result.ok) {
                if (index + 1 < steps.length) {
                  results.push("Remaining steps skipped.");
                }
                break;
              }
            }
          } catch {
            const outcome = dispatched
              ? "Outcome unconfirmed. Inspect the target before retrying."
              : "Task expired or authorization changed. No further steps ran.";
            audit(dispatched ? "outcome unconfirmed" : "remaining steps cancelled");
            results.push(outcome);
          } finally {
            peer?.release();
          }
          assertDelivery();
          const receipt = await appendAssistantMessageToSessionTranscript({
            agentId,
            sessionKey,
            storePath,
            expectedSessionId: sessionId,
            expectedLifecycleRevision: lifecycleRevision ?? null,
            idempotencyKey: "session-task:" + taskId,
            assertCurrent: assertDelivery,
            text: `Task ${taskId}: ${results.join(" ")}`,
          });
          if (!receipt.ok) {
            throw new Error("Task result could not be delivered.");
          }
          audit("result delivered");
        } finally {
          destination.release();
        }
      } finally {
        clearTimeout(timer);
        clearTimeout(expiry);
        execution.removeEventListener("abort", cancel);
        pending.delete(taskId);
      }
    };
    void runInDetachedAsyncContext(() =>
      withExecRequestTurn({ identity: { ...identity, storePath }, owners }, run),
    )
      .catch(() => {
        audit(Date.now() >= expiresAt ? "expired" : "stopped or unconfirmed");
        if (!lifetime.aborted) {
          context.logGateway.warn("Session task stopped before delivery.");
        }
      })
      .finally(release);
    return jsonResult({
      status: resumer ? "pending" : "scheduled",
      taskId,
      approved,
      expiresAt,
      trigger,
      scope,
    });
  } catch (error) {
    controller.abort();
    release();
    throw error;
  }
}
