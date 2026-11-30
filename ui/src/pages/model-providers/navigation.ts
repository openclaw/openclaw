import type { ApplicationContext } from "../../app/context.ts";
import { SAVED_ACCOUNTS_TARGET_ID } from "../config/route-data.ts";

export function modelPickerNavigation(
  context: ApplicationContext | undefined,
  agentId: string | null,
) {
  return {
    onModelSetup: (provider?: string) =>
      navigateToModelProvider(context, agentId, provider, { connect: true }),
    onProviderSettings: (provider: string) => navigateToModelProvider(context, agentId, provider),
    onModelAccounts: () => context?.navigate("profile", { hash: `#${SAVED_ACCOUNTS_TARGET_ID}` }),
  };
}

export function navigateToModelProvider(
  context: Pick<ApplicationContext, "navigate" | "settingsAgentSelection"> | undefined,
  agentId: string | null,
  provider: string | undefined,
  options: { connect?: boolean } = {},
) {
  if (!provider) {
    context?.navigate("model-setup");
    return;
  }
  // Settings owns a separate agent selection; preserve the composer's source agent.
  context?.settingsAgentSelection.set(agentId);
  context?.navigate("model-providers", {
    search: `?provider=${encodeURIComponent(provider)}${options.connect ? "&connect=1" : ""}`,
  });
}
