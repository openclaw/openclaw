import {
  createWebSearchProviderContractFields,
  type WebSearchProviderPlugin,
} from "openclaw/plugin-sdk/provider-web-search-contract";

export function createClaudeCliWebSearchProvider(): WebSearchProviderPlugin {
  return {
    id: "claude-cli",
    label: "Claude Code Native Search",
    hint: "Requires a Claude Code chat. Uses its current model and sign-in.",
    configPath: null,
    onboardingScopes: ["text-inference"],
    requiresCredential: false,
    envVars: [],
    placeholder: "(uses the selected Claude CLI account)",
    signupUrl: "https://claude.ai/",
    docsUrl: "https://docs.openclaw.ai/tools/web",
    credentialPath: "",
    ...createWebSearchProviderContractFields({
      credentialPath: "",
      searchCredential: { type: "none" },
      selectionPluginId: "anthropic",
    }),
    createTool: () => null,
  };
}
