import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveManifestDeprecatedProviderAuthChoice } from "../plugins/provider-auth-choices.js";
import type { AuthChoice } from "./onboard-types.js";

export function resolveLegacyOnboardAuthChoice(
  authChoice: AuthChoice | undefined,
  params?: {
    config?: OpenClawConfig;
    workspaceDir?: string;
    env?: NodeJS.ProcessEnv;
  },
):
  | { authChoice: AuthChoice | undefined; deprecated?: undefined }
  | {
      authChoice: AuthChoice;
      deprecated: { message: string; nonInteractiveError: string };
    } {
  if (authChoice === "oauth") {
    return { authChoice: "setup-token" };
  }
  if (authChoice !== "claude-cli") {
    return { authChoice };
  }
  const deprecatedChoice = resolveManifestDeprecatedProviderAuthChoice(authChoice, params);
  if (!deprecatedChoice) {
    return { authChoice };
  }
  const replacementLabel = deprecatedChoice.choiceLabel.trim() || "the replacement auth choice";
  return {
    authChoice: deprecatedChoice.choiceId,
    deprecated: {
      message: `Auth choice "${authChoice}" is deprecated; using ${replacementLabel} setup instead.`,
      nonInteractiveError: [
        `Auth choice "${authChoice}" is deprecated.`,
        `Use "--auth-choice ${deprecatedChoice.choiceId}".`,
      ].join("\n"),
    },
  };
}
