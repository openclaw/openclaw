/**
 * Canonical identity of the scheduler agent tool. Single source of truth for
 * every name-keyed consumer (policy lists, factory descriptors, runtime
 * observers, prompts); never spell the tool name as a string literal.
 */
export const AUTOMATIONS_TOOL_NAME = "automations";

/** Operations needed to find and change an existing definition, not to run new work. */
export const isPersonalAutomationEditAction = (action: string) =>
  action === "list" || action === "get" || action === "update";

/** Scheduler status exposes global metadata; caller-scoped inspection reads only caller-visible records. */
export const CRON_SCOPED_READ_ACTIONS: readonly string[] = ["list", "get", "runs"];

/**
 * "cron" is a permanently accepted alias for the scheduler tool in persisted
 * allow/deny config, old transcripts, and inbound calls (owner decision,
 * RFC 0026; same contract as bash -> exec). Not migration debt: no doctor
 * rewrite, no removal window.
 */
export function isAutomationsToolName(name: string): boolean {
  return name === AUTOMATIONS_TOOL_NAME || name === "cron";
}
