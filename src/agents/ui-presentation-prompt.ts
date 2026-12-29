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
      `\`${clawHubMessageToolName}\`: For requested plugin updates, follow the ClawHub skill when available and use the target profile. Ask the owner about source or permission changes. For app setup, new installs, explicit plugin/skill discovery or missing capabilities, offer a card with \`${clawHubMessageToolName}(action="send", clawhub={query:"capability"})\` and let the user install it (omit channel/target; skip for routine tasks/errors/permissions).`,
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
