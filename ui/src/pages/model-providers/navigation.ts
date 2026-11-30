import type { ApplicationContext } from "../../app/context.ts";
import { SAVED_ACCOUNTS_TARGET_ID } from "../config/route-data.ts";

export function openSavedAccounts(context: Pick<ApplicationContext, "navigate"> | undefined) {
  context?.navigate("profile", { hash: `#${SAVED_ACCOUNTS_TARGET_ID}` });
}

/** Opening Settings for an existing failure does not choose a credential store. */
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
  // Settings owns a separate agent selection; preserve the composer's source agent.
  context?.settingsAgentSelection.set(agentId);
  openModelProviderSettings(context, provider, provider ? options : { connect: true });
}
