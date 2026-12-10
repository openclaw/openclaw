import { toAgentRequestSessionKey } from "../routing/session-key.js";

const FIRST_RUN_WELCOME_SESSION = "dashboard:welcome";

export function firstRunWelcomeSessionKey(agentId: string): string {
  return `agent:${agentId}:${FIRST_RUN_WELCOME_SESSION}`;
}

export function isFirstRunWelcomeSessionKey(sessionKey: string): boolean {
  return toAgentRequestSessionKey(sessionKey) === FIRST_RUN_WELCOME_SESSION;
}
