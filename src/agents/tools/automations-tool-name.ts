export const AUTOMATIONS_TOOL_NAME = "automations";

export const isPersonalAutomationAction = (
  action: string,
  allowCreation: boolean,
  allowReminders = false,
) =>
  action === "list" ||
  action === "get" ||
  action === "update" ||
  action === "run" ||
  action === "runs" ||
  (allowCreation && (action === "plan" || action === "add")) ||
  (allowReminders && action === "add");

export const CRON_SCOPED_READ_ACTIONS: readonly string[] = ["list", "get", "runs"];

export function isAutomationsToolName(name: string): boolean {
  return name === AUTOMATIONS_TOOL_NAME || name === "cron";
}
