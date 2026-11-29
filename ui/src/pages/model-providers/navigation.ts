import type { ApplicationContext } from "../../app/context.ts";

/** Opening Settings for an existing failure does not choose a credential store. */
export function openModelProviderSettings(
  context: Pick<ApplicationContext, "navigate"> | undefined,
  provider?: string,
  options: { connect?: boolean } = {},
) {
  context?.navigate(
    "model-providers",
    provider
      ? {
          search: `?provider=${encodeURIComponent(provider)}${options.connect ? "&connect=1" : ""}`,
        }
      : undefined,
  );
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
  openModelProviderSettings(context, provider, options);
}
