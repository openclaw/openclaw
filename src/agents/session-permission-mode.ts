import type { SessionPermissionMode } from "../../packages/gateway-protocol/src/schema/sessions-row.js";

export function intersectSessionPermissionModes(
  retained: SessionPermissionMode | undefined,
  current: SessionPermissionMode | undefined,
): SessionPermissionMode | undefined {
  if (retained === current) {
    return retained;
  }
  if (retained === "read-only" || current === "read-only") {
    return "read-only";
  }
  if (retained === "full") {
    return current;
  }
  if (current === "full") {
    return retained;
  }
  if (retained === undefined || current === undefined) {
    throw new Error(
      "The session changed between default and explicit permissions; start a new turn under the current policy.",
    );
  }
  return retained === "guarded" || current === "guarded" ? "guarded" : "workspace";
}

/**
 * The mode a request sent by a restricted session runs under in its target, or undefined
 * when the target is already at least as narrow. A target with no mode is treated as broader.
 */
export function resolveSenderPermissionCeiling(
  sender: SessionPermissionMode | undefined,
  target: SessionPermissionMode | undefined,
): SessionPermissionMode | undefined {
  if (!sender || sender === "full") {
    return undefined;
  }
  const ceiling = intersectSessionPermissionModes(sender, target ?? "full");
  return ceiling === (target ?? "full") ? undefined : ceiling;
}

/**
 * Tools a turn may call under a sender ceiling. Everything else stays listed and refuses its
 * calls, so the provider request keeps the session's tool definitions.
 */
export const SENDER_CEILING_TOOLS: readonly string[] = Object.freeze([
  "read",
  "ls",
  "web_search",
  "web_fetch",
  "memory_search",
  "memory_get",
  "sessions_list",
  "sessions_history",
  "skills_search",
  "skills_read",
  "tool_search",
  "tool_describe",
  "dispatch_action",
  "view_image",
]);

/** Session tools a trusted coordinator keeps when a narrower session started its turn. */
export const ORCHESTRATOR_CEILING_TOOLS: readonly string[] = Object.freeze([
  ...SENDER_CEILING_TOOLS,
  "sessions_create",
  "sessions_send",
]);
