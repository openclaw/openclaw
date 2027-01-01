import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeAcceptedSessionSpawnResult } from "../agents/accepted-session-spawn.js";
import { SUBAGENT_KILL_TASK_ERROR } from "../agents/subagents/registry/subagent-control.types.js";
import { isTerminalSessionStatus } from "../config/sessions/types.js";
import { NESTED_TOOL_ACTIVITY_CUSTOM_TYPE } from "../sessions/nested-tool-activity.js";
import { extractAssistantPhaseText } from "../shared/chat-message-content.js";
import { messageSubagentCompletions } from "../shared/subagent-completion.js";
import type { AcpAgentWaitResult, AcpPendingPrompt } from "./translator.prompt-state.js";

type YieldedChildren = Map<string, string>;

export function resolveYieldedRunTimeout(
  run: AcpPendingPrompt["run"],
  history: unknown,
): AcpAgentWaitResult | "interrupted" | undefined {
  const page = asRecord(history);
  const session = asRecord(page.sessionInfo);
  if (
    page.inFlightRun ||
    session.hasActiveRun !== false ||
    (Array.isArray(session.activeRunIds) && session.activeRunIds.length > 0) ||
    !isTerminalSessionStatus(session.status)
  ) {
    return undefined;
  }
  const ownsReply = (id: unknown) => typeof id === "string" && run.routes.get(id) === "reply";
  if (session.status !== "done" || !ownsReply(session.lastRunId)) {
    return "interrupted";
  }
  if (ownsReply(session.silentReplyRunId)) {
    return { status: "ok", terminalReply: { disposition: "silent" } };
  }
  const last = asRecord(Array.isArray(page.messages) ? page.messages.at(-1) : undefined);
  const metadata = asRecord(last["__openclaw"]);
  const stop = last.stopReason;
  if (
    last.role !== "assistant" ||
    !ownsReply(metadata.runId) ||
    last.endTurn === false ||
    stop === "toolUse" ||
    stop === "error" ||
    (stop !== "stop" &&
      stop !== "length" &&
      stop !== "max_tokens" &&
      last.phase !== "final_answer" &&
      metadata.runTerminal !== true) ||
    !extractAssistantPhaseText(last)
  ) {
    return "interrupted";
  }
  return { status: "ok", stopReason: typeof stop === "string" ? stop : undefined };
}

function toolResult(message: Record<string, unknown>) {
  if (message.role === "toolResult") {
    return message;
  }
  if (
    message.role === "custom" &&
    message.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE &&
    Array.isArray(message.content)
  ) {
    return message.content.map(asRecord).find((block) => block.type === "toolResult");
  }
  return undefined;
}

function textDetails(result: Record<string, unknown>) {
  const text = Array.isArray(result.content)
    ? result.content.map(asRecord).find((part) => part.type === "text")?.text
    : undefined;
  return typeof text === "string" ? safeParseJsonRecord(text) : undefined;
}

function applyChildAction(children: YieldedChildren, message: Record<string, unknown>) {
  const result = toolResult(message);
  if (result?.toolName === "subagents" && result.isError !== true) {
    const receipt = asRecord(result.details ?? textDetails(result));
    const target = asRecord(receipt.targetState);
    const task = asRecord(target.task);
    if (
      receipt.action === "cancel" &&
      receipt.found === true &&
      receipt.killed === true &&
      !receipt.error &&
      target.state === "terminal" &&
      task.status === "cancelled" &&
      task.error === SUBAGENT_KILL_TASK_ERROR &&
      typeof receipt.runId === "string" &&
      children.get(receipt.runId) === receipt.sessionKey
    ) {
      children.delete(receipt.runId);
    }
  }
  return result;
}

export function pendingYieldDecision(
  children: YieldedChildren,
  message: Record<string, unknown>,
): boolean | undefined {
  const result = applyChildAction(children, message);
  if (result?.toolName !== "sessions_yield") {
    return undefined;
  }
  if (result.isError === true) {
    return false;
  }
  const { status, pendingChildren } = asRecord(result.details ?? textDetails(result));
  return (
    status === "already_pending" &&
    Array.isArray(pendingChildren) &&
    pendingChildren.some((entry) => {
      const child = asRecord(entry);
      return (
        child.wakeArmed === true &&
        (child.state === "running" || child.state === "completing") &&
        typeof child.runId === "string" &&
        typeof child.childSessionKey === "string" &&
        children.get(child.runId) === child.childSessionKey
      );
    })
  );
}

export function recordYieldedChildren(
  children: YieldedChildren,
  run: AcpPendingPrompt["run"],
  messages: unknown[],
) {
  for (const entry of messages) {
    const message = asRecord(entry);
    const parent = asRecord(message["__openclaw"]).runId;
    // History follows the same route as live events. The previous parent's
    // abort route cannot supply spawns for the new reply.
    if (typeof parent !== "string" || run.routes.get(parent) !== "reply") {
      continue;
    }
    const result = applyChildAction(children, message);
    if (result?.toolName !== "sessions_spawn") {
      continue;
    }
    const spawn =
      normalizeAcceptedSessionSpawnResult(result) ??
      normalizeAcceptedSessionSpawnResult({ details: textDetails(result) });
    if (spawn?.expectsCompletionMessage) {
      children.set(spawn.runId, spawn.childSessionKey);
    }
  }
}

export function takeYieldSuccessor(children: YieldedChildren, entry: unknown): string | undefined {
  const metadata = asRecord(asRecord(entry)["__openclaw"]);
  if (
    asRecord(metadata.continuation).source !== "subagent" ||
    typeof metadata.runId !== "string" ||
    !metadata.runId
  ) {
    return undefined;
  }
  let matched = false;
  for (const child of messageSubagentCompletions(entry)) {
    if (children.get(child.runId) === child.sessionKey) {
      children.delete(child.runId);
      matched = true;
    }
  }
  return matched ? metadata.runId : undefined;
}
