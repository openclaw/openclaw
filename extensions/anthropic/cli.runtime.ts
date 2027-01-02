import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { CliBackendWorktreeRefusalError } from "openclaw/plugin-sdk/cli-backend";
import type {
  CliBackendExecuteContextV2,
  CliBackendMessageInjection,
  CliBackendLiveSessionCapability,
  CliBackendLiveSessionHandle,
  CliBackendToolPermissionResult,
} from "openclaw/plugin-sdk/cli-backend";
import { runInDetachedAsyncContext } from "openclaw/plugin-sdk/concurrency-runtime";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  clampPositiveTimerTimeoutMs,
  parseStrictPositiveInteger,
} from "openclaw/plugin-sdk/number-runtime";
import { OwnedStdioCleanupError } from "openclaw/plugin-sdk/process-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { createClaudeUserInput } from "./cli-input-message.js";
import { isFailedClaudeResult } from "./cli-output.js";
import type { ClaudeCliSecretInput } from "./cli-process.js";
import { prepareClaudeCliTransportArgs } from "./cli-runtime-args.js";
import * as promptHooks from "./cli-runtime-prompt-context.js";
import { createClaudeTurnStatus } from "./cli-runtime-status.js";
import * as tasks from "./cli-runtime-tasks.js";
import { createClaudeCliTransport, type ClaudeCliTransport } from "./cli-transport.js";
import { createClaudeCliUserInputAuthorizer } from "./cli-user-input.js";

const IDLE_TIMEOUT_MS = 10 * 60 * 1_000;

export type ClaudeCliExecuteContext = CliBackendExecuteContextV2 & {
  prepareCredentialUse?: () => Promise<void>;
};
type ClaudeCliTurn = {
  context: ClaudeCliExecuteContext;
  controller: AbortController;
  userInput: ReturnType<typeof createClaudeCliUserInputAuthorizer>;
  events: PassThrough;
  inputUuid: string;
  submittedInputUuids: Set<string>;
  inputStarted: boolean;
  promptSubmitted: boolean;
  promptInputUuid: string;
  sawTerminalResult: boolean;
  interrupted: boolean;
  yieldStopped: boolean;
  promptIds: Set<string>;
  childLaunches: Map<string, string>;
  childRuns: Map<string, { agentId: string; promptId?: string; completed?: boolean }>;
  foregroundTaskIds: Set<string>;
  foregroundBashToolUseIds: Set<string>;
  pendingBackgroundTaskIds: Set<string>;
  taskNotifications: Map<string, "queued" | "replayed">;
  replayedTaskId?: string;
  injectedInputs: Map<
    string,
    {
      text: string;
      promptContext?: CliBackendExecuteContextV2["promptContext"];
      started: ReturnType<typeof createDeferred<void>>;
    }
  >;
  heldResult?: Record<string, unknown>;
  error?: Error;
};
type ClaudeCliSession = {
  handle: CliBackendLiveSessionHandle;
  capability?: CliBackendLiveSessionCapability;
  transport?: ClaudeCliTransport;
  transportStartup?: ReturnType<typeof createClaudeCliTransport>;
  currentTurn?: ClaudeCliTurn;
  idleTimer?: ReturnType<typeof setTimeout>;
  hasInputLifecycle: boolean;
  nativeSessionId?: string;
  closed: boolean;
  taskOwners: Map<string, string | false>;
  taskRuns: Map<string, string>;
  runningDescendants: Map<string, string | undefined>;
};
const sessions = new WeakMap<CliBackendLiveSessionHandle, ClaudeCliSession>();

function activeTurn(session: ClaudeCliSession): ClaudeCliTurn | undefined {
  const turn = session.currentTurn;
  if (
    !turn ||
    turn.interrupted ||
    turn.controller.signal.aborted ||
    turn.context.abortSignal?.aborted
  ) {
    return undefined;
  }
  if (session.hasInputLifecycle && !turn.inputStarted) {
    return undefined;
  }
  try {
    turn.context.assertCurrent?.();
    return turn;
  } catch {
    return undefined;
  }
}

async function authorizeTool(
  session: ClaudeCliSession,
  request: Record<string, unknown>,
  signal: AbortSignal,
): Promise<CliBackendToolPermissionResult> {
  const turn = activeTurn(session);
  const { input, tool_name: toolName } = request;
  if (!turn || signal.aborted || typeof toolName !== "string" || !isRecord(input)) {
    return {
      behavior: "deny",
      message: "The OpenClaw run or native tool input is no longer valid.",
    };
  }
  const toolUseId = typeof request.tool_use_id === "string" ? request.tool_use_id : undefined;
  const abortSignal = AbortSignal.any([signal, turn.controller.signal]);
  try {
    const decision =
      toolName === "AskUserQuestion"
        ? await turn.userInput.authorize({ input, signal: abortSignal, toolUseId })
        : await turn.context.requestToolPermission({
            toolName,
            toolInput: input,
            cwd: typeof request.cwd === "string" ? request.cwd : undefined,
            toolCallId: toolUseId,
            abortSignal,
          });
    if (activeTurn(session) !== turn || abortSignal.aborted) {
      return { behavior: "deny", message: "The OpenClaw run is no longer active." };
    }
    if (
      decision.behavior === "allow" &&
      toolName === "Bash" &&
      toolUseId &&
      decision.updatedInput.run_in_background !== true
    ) {
      turn.foregroundBashToolUseIds.add(toolUseId);
    }
    return decision;
  } catch {
    return { behavior: "deny", message: "OpenClaw could not authorize this tool call." };
  }
}

function resolvePromptContext(turn: ClaudeCliTurn, prompt: unknown) {
  if (turn.promptInputUuid !== turn.inputUuid) {
    return turn.injectedInputs.get(turn.promptInputUuid)?.promptContext;
  }
  const injected = [...turn.injectedInputs].find(([, input]) => input.text === prompt);
  if (!injected) {
    return turn.context.promptContext;
  }
  turn.promptInputUuid = injected[0];
  return injected[1].promptContext;
}

async function handleRequest(
  session: ClaudeCliSession,
  request: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown> | (() => Record<string, unknown>)> {
  if (request.subtype === "can_use_tool") {
    return { ...(await authorizeTool(session, request, signal)), toolUseID: request.tool_use_id };
  }
  if (request.subtype !== "hook_callback" || !isRecord(request.input)) {
    throw new Error("Unsupported Claude CLI control request.");
  }
  const input = request.input;
  const turn = activeTurn(session);
  if (request.callback_id === "PostToolUse" && input.hook_event_name === "PostToolUse") {
    return () => {
      if (
        turn &&
        input.tool_name === "mcp__openclaw__sessions_yield" &&
        turn.context.completeYieldTurn?.()
      ) {
        turn.yieldStopped = true;
        return { continue: false, suppressOutput: true };
      }
      return {};
    };
  }
  if (request.callback_id === "WorktreeCreate" && input.hook_event_name === "WorktreeCreate") {
    if (
      !turn ||
      signal.aborted ||
      typeof input.name !== "string" ||
      typeof input.cwd !== "string"
    ) {
      throw new CliBackendWorktreeRefusalError(
        !turn || signal.aborted ? "inactive-run" : "invalid-request",
      );
    }
    const created = await turn.context.worktrees.create({
      name: input.name,
      repository: input.cwd,
      signal: AbortSignal.any([signal, turn.controller.signal]),
    });
    return { hookSpecificOutput: { hookEventName: "WorktreeCreate", worktreePath: created.path } };
  }
  if (request.callback_id === "WorktreeRemove" && input.hook_event_name === "WorktreeRemove") {
    if (!turn || signal.aborted || typeof input.worktree_path !== "string") {
      throw new CliBackendWorktreeRefusalError(
        !turn || signal.aborted ? "inactive-run" : "invalid-request",
      );
    }
    await turn.context.worktrees.remove({
      path: input.worktree_path,
      signal: AbortSignal.any([signal, turn.controller.signal]),
    });
    return {};
  }
  const slot = promptHooks.promptContextHookSlot(request.callback_id);
  if (slot >= 0 && input.hook_event_name === "UserPromptSubmit") {
    if (!turn || signal.aborted) {
      return {};
    }
    turn.promptSubmitted = true;
    if (
      slot === 0 &&
      turn.promptIds.size < 128 &&
      typeof input.prompt_id === "string" &&
      (turn.submittedInputUuids.has(input.prompt_id) ||
        input.prompt === turn.context.prompt ||
        [...turn.injectedInputs.values()].some((entry) => entry.text === input.prompt))
    ) {
      turn.promptIds.add(input.prompt_id);
    }
    const promptContext = resolvePromptContext(turn, input.prompt);
    const additionalContext = promptHooks.promptContextHookValue(promptContext, slot);
    return additionalContext
      ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } }
      : {};
  }
  if (request.callback_id === "PreToolUse" && input.hook_event_name === "PreToolUse") {
    if (
      turn &&
      !signal.aborted &&
      typeof input.tool_name === "string" &&
      input.tool_name.startsWith("mcp__openclaw__")
    ) {
      try {
        if (typeof input.cwd !== "string" || !isRecord(input.tool_input)) {
          throw new Error("MCP tool call needs its native working directory and input.");
        }
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            updatedInput: await turn.context.worktrees.bindMcpToolCall({
              cwd: input.cwd,
              input: input.tool_input,
            }),
          },
        };
      } catch (error) {
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              error instanceof CliBackendWorktreeRefusalError
                ? error.message
                : "OpenClaw couldn’t bind this tool call to the task’s workspace. Start a new turn.",
          },
        };
      }
    }
    const decision = await authorizeTool(
      session,
      {
        tool_name: input.tool_name,
        input: input.tool_input,
        cwd: input.cwd,
        tool_use_id: request.tool_use_id ?? input.tool_use_id,
      },
      signal,
    );
    const toolId = input.tool_use_id ?? request.tool_use_id;
    if (
      turn &&
      turn.childLaunches.size < 128 &&
      decision.behavior === "allow" &&
      (input.tool_name === "Agent" || input.tool_name === "SendMessage") &&
      typeof toolId === "string" &&
      typeof input.prompt_id === "string" &&
      turn.promptIds.has(input.prompt_id)
    ) {
      turn.childLaunches.set(toolId, input.prompt_id);
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: decision.behavior,
        ...(decision.behavior === "allow"
          ? { updatedInput: decision.updatedInput }
          : { permissionDecisionReason: decision.message }),
      },
    };
  }
  throw new Error("Unknown Claude CLI hook callback.");
}

function rejectInjectedInputs(turn: ClaudeCliTurn, error: Error) {
  for (const input of turn.injectedInputs.values()) {
    input.started.reject(error);
  }
}

function canInjectInput(session: ClaudeCliSession, turn: ClaudeCliTurn): boolean {
  return (
    !turn.yieldStopped &&
    session.hasInputLifecycle &&
    turn.promptSubmitted &&
    activeTurn(session) === turn
  );
}

async function injectInput(
  session: ClaudeCliSession,
  turn: ClaudeCliTurn,
  text: string,
  withCurrent: (submit: () => void) => Promise<void>,
  options?: Parameters<CliBackendMessageInjection["queueMessage"]>[2],
) {
  const uuid = randomUUID();
  const started = createDeferred<void>();
  void started.promise.catch(() => {});
  let written: Promise<void> | undefined;
  await withCurrent(() => {
    if (!session.transport || !canInjectInput(session, turn)) {
      throw new Error("The Claude CLI turn cannot accept more input.");
    }
    turn.injectedInputs.set(uuid, { text, started, promptContext: options?.promptContext });
    turn.submittedInputUuids.add(uuid);
    written = session.transport.send(
      createClaudeUserInput({
        text,
        uuid,
        hostGenerated: options?.promptOrigin === "host",
        images: options?.images,
        sessionId: turn.context.sessionId,
      }),
    );
    void written.catch(() => {});
  });
  if (!written) {
    throw new Error("The host did not admit Claude CLI input.");
  }
  try {
    await written;
  } catch (error) {
    turn.injectedInputs.delete(uuid);
    throw error;
  }
  options?.onInputWritten?.();
  await started.promise;
  const { nativeSessionId: cliSessionId } = session;
  return cliSessionId ? { cliSessionId, externalId: uuid } : undefined;
}

function closeSession(session: ClaudeCliSession, error?: unknown) {
  if (session.closed) {
    return;
  }
  session.closed = true;
  clearTimeout(session.idleTimer);
  session.idleTimer = undefined;
  session.capability?.remove(session.handle);
  const turn = session.currentTurn;
  session.currentTurn = undefined;
  if (turn) {
    turn.error = toErrorObject(error, "Claude CLI live session closed.");
    rejectInjectedInputs(turn, turn.error);
    turn.controller.abort();
    turn.events.end();
  }
  session.transport?.close();
}

function armIdleTimeout(session: ClaudeCliSession) {
  if (session.closed || session.currentTurn || session.idleTimer) {
    return;
  }
  session.idleTimer = runInDetachedAsyncContext(() =>
    setTimeout(() => session.handle.close("idle"), IDLE_TIMEOUT_MS),
  );
  session.idleTimer.unref();
}

function completeTurn(session: ClaudeCliSession, turn: ClaudeCliTurn, failed = false) {
  const holdsBackgroundTasks =
    turn.pendingBackgroundTaskIds.size > 0 || session.runningDescendants.size > 0;
  session.currentTurn = undefined;
  const orphanedInput = turn.injectedInputs.size > 0;
  rejectInjectedInputs(
    turn,
    new Error("Claude CLI turn ended before its injected input completed."),
  );
  turn.controller.abort();
  turn.events.end();
  if (!session.capability || holdsBackgroundTasks || orphanedInput || failed) {
    session.handle.close(holdsBackgroundTasks || orphanedInput ? "abort" : "idle");
  } else {
    armIdleTimeout(session);
  }
}

async function emitHeldInterimResult(turn: ClaudeCliTurn) {
  const heldResult = turn.heldResult;
  if (!heldResult) {
    return;
  }
  turn.heldResult = undefined;
  if (!turn.events.write({ ...heldResult, openclaw_interim_result: true })) {
    await once(turn.events, "drain", { signal: turn.controller.signal });
  }
}

function childRunKey(message: Record<string, unknown>, taskId: string) {
  return typeof message.run_id === "string" && message.run_id
    ? `run:${message.run_id}`
    : `task:${taskId}`;
}

function openClawMcpStatus(servers: unknown) {
  const server = Array.isArray(servers)
    ? servers.find((entry) => isRecord(entry) && entry.name === "openclaw")
    : undefined;
  return isRecord(server) ? String(server.status) : undefined;
}

async function waitForOpenClawMcp(
  transport: ClaudeCliTransport,
  signal: AbortSignal,
  timeoutMs: number | undefined,
) {
  const deadline = Date.now() + (timeoutMs ?? 30_000);
  let status: string | undefined;
  let interval = 25;
  do {
    const reply = await raceWithTimeout(
      transport.mcpStatus(),
      status === "pending" ? deadline - Date.now() : (timeoutMs ?? 5_000),
      () => undefined,
      { signal },
    );
    if (!reply) {
      return status;
    }
    status = openClawMcpStatus(reply.mcpServers);
    if (status !== "pending") {
      return status;
    }
    await delay(Math.min(interval, deadline - Date.now()), undefined, { signal });
    interval = Math.min(interval * 2, 500);
  } while (Date.now() < deadline);
  return status;
}

async function acceptMessage(session: ClaudeCliSession, message: Record<string, unknown>) {
  if (message.type === "system" && message.subtype === "init") {
    const status = openClawMcpStatus(message.mcp_servers);
    if (status !== undefined && status !== "connected") {
      closeSession(
        session,
        new Error(
          `Claude Code started without the OpenClaw MCP server (status ${status}). The CLI process was retired; retry the request to start a fresh process.`,
        ),
      );
      return;
    }
    session.nativeSessionId =
      typeof message.session_id === "string" ? message.session_id : undefined;
    session.hasInputLifecycle =
      Array.isArray(message.capabilities) && message.capabilities.includes("msg_lifecycle_v1");
  }
  const turn = session.currentTurn;
  let taskId: string | undefined;
  let parentRuns = false;
  if (message.type === "system") {
    parentRuns = tasks.recordRunningDescendants(session.runningDescendants, message);
    const input = turn && (!session.hasInputLifecycle || turn.inputStarted) ? turn : undefined;
    const inputUuid = input?.inputUuid ?? "";
    if (message.subtype === "background_tasks_changed") {
      const snapshot = Array.isArray(message.tasks) ? message.tasks.filter(isRecord) : [];
      for (const task of snapshot) {
        tasks.recordTaskOwnership(session, task, inputUuid);
      }
      if (input && !input.interrupted) {
        tasks.acquireBackgroundTaskHolds(session, input, snapshot);
      }
    } else {
      taskId = tasks.recordTaskOwnership(session, message, inputUuid);
    }
  }
  if (!turn) {
    return;
  }
  if (turn.interrupted) {
    return;
  }
  if (message.type === "command_lifecycle") {
    if (message.state === "started" && message.command_uuid === turn.inputUuid) {
      turn.inputStarted = true;
    }
    const injectedUuid =
      typeof message.command_uuid === "string" ? message.command_uuid : undefined;
    const injected = injectedUuid ? turn.injectedInputs.get(injectedUuid) : undefined;
    if (injected && injectedUuid && message.state === "started") {
      turn.promptInputUuid = injectedUuid;
      injected.started.resolve();
      await emitHeldInterimResult(turn);
    } else if (
      injected &&
      injectedUuid &&
      (message.state === "completed" ||
        message.state === "cancelled" ||
        message.state === "discarded" ||
        message.state === "refused")
    ) {
      if (message.state === "completed") {
        injected.started.resolve();
      } else {
        injected.started.reject(new Error(`Claude CLI ${message.state} the injected input.`));
      }
      turn.injectedInputs.delete(injectedUuid);
      if (turn.promptInputUuid === injectedUuid) {
        turn.promptInputUuid = turn.inputUuid;
      }
      const heldResult = turn.heldResult;
      if (
        heldResult &&
        turn.injectedInputs.size === 0 &&
        turn.pendingBackgroundTaskIds.size === 0
      ) {
        turn.heldResult = undefined;
        if (!turn.events.write(heldResult)) {
          await once(turn.events, "drain", { signal: turn.controller.signal });
        }
        completeTurn(session, turn);
      }
    }
    return;
  }
  if (
    session.hasInputLifecycle &&
    !turn.inputStarted &&
    !(message.type === "system" && message.subtype === "init")
  ) {
    return;
  }
  if (
    message.type === "system" &&
    message.subtype === "task_started" &&
    message.task_type === "local_agent" &&
    taskId &&
    turn.childRuns.size <= 128
  ) {
    const toolId = message.tool_use_id;
    const promptId = typeof toolId === "string" ? turn.childLaunches.get(toolId) : undefined;
    if (promptId || session.taskOwners.get(taskId) === turn.inputUuid) {
      const key = childRunKey(message, taskId);
      turn.childRuns.set(key, {
        agentId: taskId,
        promptId: turn.childRuns.has(key) ? undefined : promptId,
      });
    }
    if (typeof toolId === "string") {
      turn.childLaunches.delete(toolId);
    }
  }
  if (
    message.type === "system" &&
    message.subtype === "task_started" &&
    taskId &&
    session.taskOwners.get(taskId) === turn.inputUuid
  ) {
    if (message.is_backgrounded === false) {
      turn.foregroundTaskIds.add(taskId);
    }
    const foregroundBash =
      typeof message.tool_use_id === "string" &&
      turn.foregroundBashToolUseIds.delete(message.tool_use_id);
    if (foregroundBash && message.is_backgrounded === true) {
      turn.pendingBackgroundTaskIds.add(taskId);
    }
  }
  const replayedTaskId = tasks.readReplayedTaskId(message, turn.submittedInputUuids);
  const replay = message.type === "user" && message.isReplay === true ? message.message : undefined;
  if (replay && !parentRuns) {
    turn.replayedTaskId = replayedTaskId;
  }
  if (isRecord(replay) && Array.isArray(replay.content)) {
    replay.content = replay.content.filter(
      (block: unknown) => !isRecord(block) || block.type !== "image",
    );
  }
  if (replayedTaskId) {
    turn.pendingBackgroundTaskIds.delete(replayedTaskId);
    turn.foregroundTaskIds.delete(replayedTaskId);
    turn.taskNotifications.set(replayedTaskId, "replayed");
  }
  if (message.type === "system" && message.subtype === "task_notification" && taskId) {
    const run = turn.childRuns.get(childRunKey(message, taskId));
    if (run?.agentId === taskId && message.status === "completed") {
      run.completed = true;
    }
    if (message.status === "stopped" || parentRuns) {
      turn.pendingBackgroundTaskIds.delete(taskId);
      turn.foregroundTaskIds.delete(taskId);
      turn.taskNotifications.delete(taskId);
    } else if (turn.foregroundTaskIds.has(taskId) && !turn.pendingBackgroundTaskIds.has(taskId)) {
      turn.foregroundTaskIds.delete(taskId);
    } else {
      turn.taskNotifications.set(taskId, "queued");
    }
  }
  let completesTurn = false;
  let holdsForInput = false;
  let priorInputResult = false;
  const replayOrigin = isRecord(message.origin) ? message.origin : undefined;
  const submittedReplay =
    message.type === "user" &&
    message.isReplay === true &&
    typeof message.uuid === "string" &&
    turn.submittedInputUuids.has(message.uuid);
  const notificationReplay =
    message.type === "user" &&
    message.isReplay === true &&
    (replayedTaskId !== undefined || replayOrigin?.kind === "task-notification");
  let projectedMessage =
    submittedReplay || notificationReplay
      ? {
          ...message,
          openclaw_current_input_task:
            submittedReplay ||
            (replayedTaskId !== undefined &&
              session.taskOwners.get(replayedTaskId) === turn.inputUuid),
        }
      : message;
  let failed = false;
  if (message.type === "result") {
    failed = isFailedClaudeResult(message);
    const stoppedYield = turn.yieldStopped && message.terminal_reason === "hook_stopped" && !failed;
    if (stoppedYield) {
      projectedMessage = { ...projectedMessage, terminal_reason: undefined };
    }
    const origin = isRecord(message.origin) ? message.origin : undefined;
    const taskNotification = origin?.kind === "task-notification";
    const answersSubmittedInput = [
      message.user_message_uuid,
      ...(Array.isArray(message.user_message_uuids) ? message.user_message_uuids : []),
    ].some((uuid) => typeof uuid === "string" && turn.submittedInputUuids.has(uuid));
    const notifiedTaskId =
      taskNotification && origin.subkind === undefined
        ? typeof origin.runId === "string"
          ? session.taskRuns.get(origin.runId)
          : (turn.replayedTaskId ?? turn.taskNotifications.keys().next().value)
        : undefined;
    if (!parentRuns) {
      turn.replayedTaskId = undefined;
    }
    const currentInputTask =
      answersSubmittedInput ||
      (notifiedTaskId !== undefined && session.taskOwners.get(notifiedTaskId) === turn.inputUuid);
    if (taskNotification) {
      projectedMessage = { ...projectedMessage, openclaw_current_input_task: currentInputTask };
    }
    priorInputResult = taskNotification && !currentInputTask;
    if (taskNotification && message.subtype === "success" && !failed && notifiedTaskId) {
      turn.taskNotifications.delete(notifiedTaskId);
      turn.pendingBackgroundTaskIds.delete(notifiedTaskId);
      turn.foregroundTaskIds.delete(notifiedTaskId);
    }
    const queuedContinuation =
      turn.sawTerminalResult &&
      taskNotification &&
      message.num_turns === 0 &&
      message.result === "" &&
      message.stop_reason === null &&
      message.terminal_reason === undefined;
    if (!priorInputResult) {
      await emitHeldInterimResult(turn);
      for (const [replayedId, state] of turn.taskNotifications) {
        if (state === "replayed") {
          turn.taskNotifications.delete(replayedId);
        }
      }
      turn.sawTerminalResult = true;
      completesTurn =
        stoppedYield || (turn.pendingBackgroundTaskIds.size === 0 && !queuedContinuation) || failed;
      holdsForInput = completesTurn && !stoppedYield && !failed && turn.injectedInputs.size > 0;
    }
  }
  if (holdsForInput) {
    turn.heldResult = projectedMessage;
    return;
  }
  const outputMessage =
    message.type === "result" && !completesTurn
      ? {
          ...projectedMessage,
          openclaw_interim_result: true,
          usage: priorInputResult ? undefined : message.usage,
        }
      : projectedMessage;
  if (!turn.events.write(outputMessage)) {
    await once(turn.events, "drain", { signal: turn.controller.signal });
  }
  if (completesTurn) {
    completeTurn(session, turn, failed);
  }
}

function createSession(capability?: CliBackendLiveSessionCapability): ClaudeCliSession {
  const session: ClaudeCliSession = {
    capability,
    hasInputLifecycle: false,
    closed: false,
    taskOwners: new Map(),
    taskRuns: new Map(),
    runningDescendants: new Map(),
    handle: {
      generation: randomUUID(),
      fingerprint: capability?.fingerprint ?? randomUUID(),
      isIdle: () => !session.closed && !session.currentTurn,
      holdIdleTimeout: () => {
        clearTimeout(session.idleTimer);
        session.idleTimer = undefined;
        return () => armIdleTimeout(session);
      },
      close: (_reason, error) => closeSession(session, error),
      waitForExit: async () => {
        const startup = session.transportStartup?.catch((error: unknown) =>
          error instanceof OwnedStdioCleanupError ? Promise.reject(error) : undefined,
        );
        await (session.transport ?? (await startup))?.waitForExit();
      },
    },
  };
  sessions.set(session.handle, session);
  capability?.register(session.handle);
  return session;
}

function sessionTransportHandlers(
  session: ClaudeCliSession,
): Pick<
  Parameters<typeof createClaudeCliTransport>[0],
  "currentContext" | "onMessage" | "onRequest" | "onError"
> {
  return {
    currentContext: () => session.currentTurn?.context,
    onMessage: (message) => acceptMessage(session, message),
    onRequest: async (request, signal) => {
      if (request.subtype === "elicitation") {
        return () => ({ action: "decline" });
      }
      const admittedTurn = activeTurn(session);
      const response = await handleRequest(session, request, signal);
      return () => {
        if (admittedTurn && activeTurn(session) === admittedTurn && !signal.aborted) {
          return typeof response === "function" ? response() : response;
        }
        const message = "The OpenClaw run is no longer active.";
        if (request.callback_id === "WorktreeCreate" || request.callback_id === "WorktreeRemove") {
          throw new CliBackendWorktreeRefusalError("inactive-run");
        }
        if (request.subtype === "can_use_tool") {
          return { behavior: "deny", message, toolUseID: request.tool_use_id };
        }
        return request.callback_id === "PreToolUse"
          ? {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: message,
              },
            }
          : {};
      };
    },
    onError: (error) => session.handle.close("abort", error),
  };
}

function startSessionTransport(
  session: ClaudeCliSession,
  context: ClaudeCliExecuteContext,
  secretInput?: ClaudeCliSecretInput,
) {
  const { args, excludeDynamicSections } = prepareClaudeCliTransportArgs(context);
  const handlers = sessionTransportHandlers(session);
  return runInDetachedAsyncContext(() =>
    createClaudeCliTransport({
      ...handlers,
      context,
      args,
      secretInput,
      initialize: {
        systemPrompt: context.systemPrompt,
        systemPromptSnapshot: false,
        excludeDynamicSections,
        hooks: {
          UserPromptSubmit: [{ hookCallbackIds: promptHooks.PROMPT_CONTEXT_HOOK_IDS }],
          PreToolUse: [{ hookCallbackIds: ["PreToolUse"] }],
          PostToolUse: [
            { matcher: "^mcp__openclaw__sessions_yield$", hookCallbackIds: ["PostToolUse"] },
          ],
          WorktreeCreate: [{ hookCallbackIds: ["WorktreeCreate"] }],
          WorktreeRemove: [{ hookCallbackIds: ["WorktreeRemove"] }],
        },
      },
    }),
  );
}

async function openSessionTransport(
  session: ClaudeCliSession,
  turn: ClaudeCliTurn,
  secretInput?: ClaudeCliSecretInput,
) {
  const { context } = turn;
  const timeoutMs = clampPositiveTimerTimeoutMs(
    parseStrictPositiveInteger(context.env.MCP_TIMEOUT),
  );
  for (let attempt = 1; ; attempt++) {
    turn.controller.signal.throwIfAborted();
    context.assertCurrent?.();
    session.transportStartup = startSessionTransport(session, context, secretInput);
    const transport = await session.transportStartup;
    session.transportStartup = undefined;
    session.transport = transport;
    if (session.closed) {
      transport.close();
      throw turn.error ?? new Error("Claude CLI closed during startup.");
    }
    await transport.initialize();
    const status = context.args.includes("--mcp-config")
      ? await waitForOpenClawMcp(transport, turn.controller.signal, timeoutMs)
      : undefined;
    if (status === undefined || status === "connected") {
      return transport;
    }
    if (attempt === 2 || (status !== "failed" && status !== "pending")) {
      const attempts = attempt === 2 ? " after two attempts" : "";
      throw new Error(
        `Claude Code could not connect to the OpenClaw MCP server${attempts} (status ${status}). Your message was not sent. Resend it when the connection is available.`,
      );
    }
    transport.close();
    await transport.waitForExit();
    session.transport = undefined;
  }
}

export async function* executeClaudeCli(
  context: ClaudeCliExecuteContext,
  secretInput?: ClaudeCliSecretInput,
): AsyncIterable<Record<string, unknown>> {
  context.assertCurrent?.();
  context.abortSignal?.throwIfAborted();
  const capability = context.liveSession;
  const existing = capability?.current();
  const reusable =
    existing && existing.fingerprint === capability?.fingerprint
      ? sessions.get(existing)
      : undefined;
  if (!reusable && capability) {
    await capability.restart();
  }
  context.assertCurrent?.();
  const session = reusable ?? createSession(capability);
  session.capability = capability;
  if (session.closed || session.currentTurn) {
    throw new Error("Claude CLI live session is closed or already handling another turn.");
  }
  clearTimeout(session.idleTimer);
  session.idleTimer = undefined;
  const inputUuid = randomUUID();
  const turn: ClaudeCliTurn = {
    context,
    controller: new AbortController(),
    userInput: createClaudeCliUserInputAuthorizer(context),
    events: new PassThrough({ objectMode: true }),
    inputUuid,
    submittedInputUuids: new Set([inputUuid]),
    inputStarted: false,
    promptSubmitted: false,
    promptInputUuid: inputUuid,
    sawTerminalResult: false,
    interrupted: false,
    yieldStopped: false,
    promptIds: new Set(),
    childLaunches: new Map(),
    childRuns: new Map(),
    foregroundTaskIds: new Set(),
    foregroundBashToolUseIds: new Set(),
    pendingBackgroundTaskIds: new Set(),
    injectedInputs: new Map(),
    taskNotifications: new Map(),
  };
  session.currentTurn = turn;
  const abort = () => session.handle.close("abort", context.abortSignal?.reason);
  context.abortSignal?.addEventListener("abort", abort, { once: true });
  let startup: Promise<void> | undefined;
  try {
    startup = (async () => {
      context.abortSignal?.throwIfAborted();
      capability?.activate(session.handle);
      let transport = session.transport;
      if (!transport) {
        transport = await openSessionTransport(session, turn, secretInput);
        capability?.markReady?.(session.handle);
      }
      await context.prepareCredentialUse?.();
      context.assertCurrent?.();
      if (session.closed || session.currentTurn !== turn) {
        throw turn.error ?? new Error("Claude CLI closed before its prompt was accepted.");
      }
      context.registerTurnStatus?.(createClaudeTurnStatus(context, session, turn));
      context.registerTurnInterrupt?.({
        async interrupt(reason) {
          context.assertCurrent?.();
          if (session.currentTurn !== turn && turn.sawTerminalResult) {
            return;
          }
          if (session.closed || session.currentTurn !== turn || turn.controller.signal.aborted) {
            throw new Error("The Claude CLI turn is no longer active.");
          }
          turn.interrupted = true;
          const sourceReply = reason === "source_reply";
          const usage = sourceReply
            ? await transport.drainReplyUsage(async (frame) => {
                if (!turn.events.write(frame)) {
                  await once(turn.events, "drain", { signal: turn.controller.signal });
                }
              })
            : undefined;
          turn.controller.signal.throwIfAborted();
          turn.sawTerminalResult = true;
          if (
            !turn.events.write({
              type: "result",
              subtype: "success",
              is_error: false,
              result: "",
              ...(sourceReply ? { usage, openclaw_source_reply: true } : {}),
            })
          ) {
            await once(turn.events, "drain", { signal: turn.controller.signal });
          }
          completeTurn(session, turn);
          session.handle.close("idle");
          await session.handle.waitForExit();
        },
      });
      const hostGenerated = context.promptOrigin === "host";
      const images = context.images ?? context.promptContext?.forkInputImages;
      await transport.send(
        createClaudeUserInput({
          text: context.prompt,
          uuid: turn.inputUuid,
          hostGenerated,
          images,
          sessionId: context.sessionId,
        }),
      );
      context.registerMessageInjection?.({
        isAvailable: () => canInjectInput(session, turn),
        acceptsImages: true,
        queueMessage: (text, withCurrent, options) =>
          injectInput(session, turn, text, withCurrent, options),
      });
    })().catch((error: unknown) => session.handle.close("abort", error));
    for await (const record of turn.events) {
      if (record.type !== "result") {
        yield record;
        continue;
      }
      const runs = Array.from(turn.childRuns.values(), (r) =>
        r.completed && r.promptId ? [r.agentId, r.promptId] : null,
      );
      if (turn.childLaunches.size) {
        runs.push(null);
      }
      yield {
        ...record,
        openclaw_child_runs:
          !record.openclaw_interim_result && runs.length
            ? { session_id: session.nativeSessionId, runs }
            : undefined,
      };
    }
    await startup;
    if (turn.error) {
      throw turn.error;
    }
    if (!turn.sawTerminalResult) {
      throw new Error("Claude CLI exited without a terminal result.");
    }
  } catch (error) {
    session.handle.close("abort", error);
    throw turn.error ?? error;
  } finally {
    turn.controller.abort();
    context.abortSignal?.removeEventListener("abort", abort);
    if (session.currentTurn === turn) {
      session.handle.close("abort");
    }
    await startup;
    if (session.closed) {
      await session.handle.waitForExit();
    }
  }
}
