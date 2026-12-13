import { t } from "../../lib/reactive/i18n.ts";
import type { ModelProviderCard } from "./data.ts";

export type InstalledAgent = {
  id: string;
  name: string;
  runtimeId: string;
  installation: "installed" | "missing" | "unverified";
  enabled: boolean;
  /** Terminal command that signs the app's own CLI in on the Gateway host. */
  signInCommand?: string;
  /** Terminal command that updates the app's own CLI when it cannot list models. */
  updateCommand?: string;
};

const INSTALLATION_STATUS = {
  installed: { kind: "muted", labelKey: "modelProviders.installedAgents.status.installed" },
  unverified: { kind: "warn", labelKey: "modelProviders.installedAgents.status.unverified" },
} as const;

/** Status label and next-step hint for one detected app's row. */
export function installedAgentStatus(params: {
  agent: InstalledAgent;
  enabled: boolean;
  configuredEnabled: unknown;
  card: ModelProviderCard | undefined;
  discovering: () => boolean;
}) {
  const { agent, enabled, configuredEnabled, card } = params;
  let status: { kind: "ok" | "muted" | "warn" | "danger"; labelKey: string } =
    INSTALLATION_STATUS[agent.installation === "unverified" ? "unverified" : "installed"];
  let hint = "";
  const signInHint = agent.signInCommand
    ? t("modelProviders.installedAgents.signInCommandHint", { command: agent.signInCommand })
    : t("modelProviders.installedAgents.signInHint", { name: agent.name });
  if (agent.installation === "unverified") {
    hint = t("modelProviders.installedAgents.unverifiedHint");
  } else if (!enabled) {
    hint = t("modelProviders.installedAgents.disabledHint");
  } else if (card?.catalogStatus === "auth-rejected") {
    status = { kind: "danger", labelKey: "modelProviders.installedAgents.status.signIn" };
    hint = signInHint;
  } else if (card?.catalogStatus === "unavailable") {
    // An app on by default that lists nothing is just not set up yet; warn only after a choice.
    if (typeof configuredEnabled === "boolean") {
      status = { kind: "warn", labelKey: "modelProviders.status.modelsUnavailable" };
    }
    // An app's own CLI that cannot list models is most often too old to serve ACP.
    hint = agent.updateCommand
      ? t("modelProviders.installedAgents.updateCommandHint", {
          name: agent.name,
          command: agent.updateCommand,
        })
      : t("modelProviders.installedAgents.discoveryHint", { name: agent.name });
  } else if (card && card.availableModelCount > 0) {
    status = { kind: "ok", labelKey: "modelProviders.installedAgents.status.modelsAvailable" };
  } else if (!card?.checkingModels && !params.discovering()) {
    hint = signInHint;
  }
  // Only an app's own CLI sign-in can run from the row; it needs the catalog's rejection.
  const canSignIn =
    card?.catalogStatus === "auth-rejected" && enabled && agent.signInCommand !== undefined;
  return { status, hint, canSignIn };
}
