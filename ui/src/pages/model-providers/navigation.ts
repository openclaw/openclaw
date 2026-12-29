import type { ApplicationContext } from "../../app/context.ts";

export function openModelProviderSettings(
  context: Pick<ApplicationContext, "navigate"> | undefined,
  provider?: string,
  options: { connect?: boolean } = {},
) {
  const search = provider
    ? `?provider=${encodeURIComponent(provider)}${options.connect ? "&connect=1" : ""}`
    : options.connect
      ? "?connect=1"
      : undefined;
  context?.navigate("model-providers", search ? { search } : undefined);
}

export function navigateToModelProvider(
  context: Pick<ApplicationContext, "navigate" | "settingsAgentSelection"> | undefined,
  agentId: string | null,
  provider?: string,
  options: { connect?: boolean } = {},
) {
  context?.settingsAgentSelection.set(agentId);
  openModelProviderSettings(context, provider, provider ? options : { connect: true });
}
