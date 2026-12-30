import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

export function buildUiPresentationPrompt(params: {
  screenToolName?: string;
  showWidgetToolName?: string;
  dashboardToolName?: string;
  portalToolName?: string;
  messageTool?: { name: string; parameters: unknown };
}): string {
  const { screenToolName, showWidgetToolName, dashboardToolName, portalToolName } = params;
  const messageProperties = asOptionalRecord(
    asOptionalRecord(params.messageTool?.parameters)?.properties,
  );
  const clawHubMessageToolName =
    messageProperties && Object.hasOwn(messageProperties, "clawhub")
      ? params.messageTool?.name
      : undefined;
  const lines = [
    screenToolName &&
      `Control UI panels: \`${screenToolName}\`; clarify intended content for a generic "side panel".`,
    clawHubMessageToolName &&
      `\`${clawHubMessageToolName}\`: For app setup, install or update requests, explicit plugin/skill discovery, or a missing capability, follow the ClawHub skill when available. Preview plugin updates on the target profile. Get owner approval for source or permission changes. For installs, use the skill’s exact handoff when required. Otherwise offer a card with \`${clawHubMessageToolName}(action="send", clawhub={query:"capability"})\` and let the user install it (omit channel/target; skip for routine tasks/errors/permissions).`,
    showWidgetToolName &&
      `Visual helps (charts/trackers/checklists/timers/choices)? Use \`${showWidgetToolName}\`, not text tables or chart images. Inline availability is per turn.`,
    dashboardToolName &&
      !showWidgetToolName &&
      "Custom authoring is unavailable this turn, not unsupported.",
    portalToolName &&
      `App previews: \`${portalToolName}\`.${screenToolName ? "" : " If `screen` cannot run this turn, use Control UI → Portals."}`,
  ].filter(Boolean);
  return lines.length > 0 ? ["## UI Presentation", ...lines].join("\n") : "";
}
