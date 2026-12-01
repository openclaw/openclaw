import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { SkillStatusEntry, SkillStatusReport } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";

export type InstalledSkillPreview = { skill: SkillStatusEntry; search: string; scope: number };
const navigating = new WeakMap<ApplicationContext, InstalledSkillPreview>();

/** A selected result may seed only the loader entered by this navigation, not a later visit. */
export function withInstalledSkillPreview(
  context: ApplicationContext,
  preview: InstalledSkillPreview,
  navigate: () => void,
): void {
  navigating.set(context, preview);
  try {
    navigate();
  } finally {
    navigating.delete(context);
  }
}

export function takeInstalledSkillPreview(
  context: ApplicationContext,
  skillKey: string,
  search: string,
): InstalledSkillPreview | undefined {
  const preview = navigating.get(context);
  navigating.delete(context);
  return preview?.skill.skillKey === skillKey && preview.search === search ? preview : undefined;
}

export async function loadSkillStatusReport(
  client: GatewayBrowserClient,
  agentId: string,
): Promise<SkillStatusReport | undefined> {
  return client.request<SkillStatusReport | undefined>("skills.status", { agentId });
}
