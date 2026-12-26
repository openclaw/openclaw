import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeAcceptedSessionSpawnResult } from "../agents/accepted-session-spawn.js";
import { NESTED_TOOL_ACTIVITY_CUSTOM_TYPE } from "../sessions/nested-tool-activity.js";
import { messageSubagentCompletions } from "../shared/subagent-completion.js";
import type { AcpPendingPrompt } from "./translator.prompt-state.js";

type YieldedChildren = Map<string, string>;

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

// Only a yield result can replace a previous decision. An explicit error
// ends the wait just like an inactive or unrelated child.
export function pendingYieldDecision(
  children: YieldedChildren,
  message: Record<string, unknown>,
): boolean | undefined {
  const result = toolResult(message);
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
    const result = toolResult(message);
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
