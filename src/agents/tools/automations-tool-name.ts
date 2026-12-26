export const AUTOMATIONS_TOOL_NAME = "automations";

const PERSONAL_ACTIONS = ["list", "get", "update", "run", "runs"] as const;
const PERSONAL_CREATION = [...PERSONAL_ACTIONS, "plan", "add"] as const;

export function personalAutomationActions(allowCreation: boolean): readonly string[] {
  return allowCreation ? PERSONAL_CREATION : PERSONAL_ACTIONS;
}

export const isPersonalAutomationAction = (action: string, allowCreation: boolean) =>
  personalAutomationActions(allowCreation).includes(action);

export const CRON_SCOPED_READ_ACTIONS: readonly string[] = ["list", "get", "runs"];

export function isAutomationsToolName(name: string): boolean {
  return name === AUTOMATIONS_TOOL_NAME || name === "cron";
}
