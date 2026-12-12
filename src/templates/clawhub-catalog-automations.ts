import type { TemplatesCatalogDetailResult } from "@openclaw/gateway-protocol";
import { formatExactDuration } from "../infra/format-time/format-duration-exact.js";
import { planTemplatePortableAutomation } from "./portable-automation.js";
import type { TemplateAddPlanAction, TemplateManifest } from "./types.js";

type CatalogAutomation = NonNullable<
  TemplatesCatalogDetailResult["detail"]["contents"]
>["automations"][number];

export function projectClawHubCatalogHeartbeat(
  manifest: TemplateManifest,
  content: string | undefined,
): CatalogAutomation[] {
  const actions: TemplateAddPlanAction[] =
    content !== undefined
      ? [
          {
            kind: "workspaceFile",
            id: "HEARTBEAT.md",
            action: "write",
            target: "HEARTBEAT.md",
            blocked: false,
          },
        ]
      : [];
  try {
    planTemplatePortableAutomation({
      actions,
      heartbeat: manifest.agent.heartbeat,
      content: content === undefined ? undefined : Buffer.from(content, "utf8"),
      config: {},
      agentId: manifest.agent.id,
    });
  } catch {
    // A legacy checklist that Add cannot convert must not break catalog browsing.
    return [];
  }
  // Portable heartbeat conversion produces interval jobs, including imported tasks.
  return actions.flatMap(({ automation }) =>
    automation?.schedule.kind === "every" && automation.payload.kind === "agentTurn"
      ? [
          {
            name: automation.name,
            enabled: automation.enabled,
            schedule: `every ${formatExactDuration(automation.schedule.everyMs)}`,
            timezone: "timezone-independent",
            message: automation.payload.message,
          },
        ]
      : [],
  );
}
