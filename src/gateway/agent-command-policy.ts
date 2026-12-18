import type { GatewayClient } from "./server-methods/client-types.js";

export const AGENT_SESSION_RESET_COMMAND_RE = /^\/(new|reset)(?:\s+([\s\S]*))?$/i;

export function isAgentSessionResetCommand(message: unknown): boolean {
  return typeof message === "string" && AGENT_SESSION_RESET_COMMAND_RE.test(message);
}

export function matchAgentSessionResetCommand(
  message: string,
  client: Pick<GatewayClient, "internal"> | null | undefined,
): RegExpMatchArray | null {
  return client?.internal?.agentToolCaller?.workerMessageOwner
    ? null
    : message.match(AGENT_SESSION_RESET_COMMAND_RE);
}
