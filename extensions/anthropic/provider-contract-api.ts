import type { ProviderPlugin } from "openclaw/plugin-sdk/provider-model-shared";

const noopAuth = async () => ({ profiles: [] });

export function createAnthropicAuthMethods() {
  return {
    subscription: {
      id: "subscription",
      kind: "oauth" as const,
      label: "Use my Claude subscription",
      run: noopAuth,
      wizard: {
        choiceId: "claude-subscription",
        choiceLabel: "Use my Claude subscription",
        choiceHint: "Connect the Claude account you want this Claw to use.",
        appGuidedAuth: "oauth" as const,
        groupId: "anthropic",
        groupLabel: "Claude",
        assistantPriority: -30,
      },
    },
    cli: {
      id: "cli",
      kind: "custom" as const,
      label: "Claude CLI",
      hint: "Keep using a local Claude CLI login and run Anthropic models through the Claude CLI runtime",
      run: noopAuth,
      wizard: {
        choiceId: "anthropic-cli",
        choiceLabel: "Anthropic Claude CLI",
        choiceHint: "Keep using an existing Claude Code CLI login on this host",
        groupId: "anthropic",
        groupLabel: "Claude",
        groupHint: "Claude CLI + API key",
      },
    },
    setupToken: {
      id: "setup-token",
      kind: "token" as const,
      label: "Anthropic setup-token",
      hint: "Paste a long-lived token created with 'claude setup-token'",
      run: noopAuth,
      wizard: {
        choiceId: "setup-token",
        credentialOnly: true,
        appGuidedSecret: true,
        choiceLabel: "I already have a setup token",
        choiceHint: "Token created by running 'claude setup-token' in your terminal",
        groupId: "anthropic",
        groupLabel: "Claude",
        groupHint: "Claude CLI + API key + token",
      },
    },
    apiKey: {
      id: "api-key",
      kind: "api_key" as const,
      label: "Anthropic API key",
      hint: "Direct Anthropic API key",
      run: noopAuth,
      wizard: {
        choiceId: "apiKey",
        choiceLabel: "Use an Anthropic API key",
        groupId: "anthropic",
        groupLabel: "Claude",
        groupHint: "Claude CLI + API key",
      },
    },
  };
}

export function createAnthropicProvider(): ProviderPlugin {
  return {
    id: "anthropic",
    label: "Anthropic",
    docsPath: "/providers/models",
    hookAliases: ["claude-cli"],
    envVars: ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
    auth: Object.values(createAnthropicAuthMethods()),
  };
}
