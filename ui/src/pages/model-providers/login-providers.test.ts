/* @vitest-environment jsdom */

import { expect, it } from "vitest";
import type { ModelAuthStatusResult } from "../../api/types.ts";
import { capability, loginOption, profile } from "../../test-helpers/model-providers.ts";
import { buildLoginProviders, filterLoginProviders, providerAccounts } from "./login-providers.ts";

it("lists browser sign-in providers before key-only and token-only providers", () => {
  const providers = buildLoginProviders({
    allowQuickApiKey: true,
    authStatus: {
      ts: 1,
      providers: [],
      providerCapabilities: [
        capability("anthropic", {
          featured: true,
          quickApiKeySetup: true,
          quickApiKeyGroupLabel: "Anthropic",
        }),
        capability("gemini", {
          loginOptions: [
            loginOption("gemini-token", "gemini", "Paste token", "secret", {
              groupLabel: "Gemini",
            }),
          ],
        }),
        capability("xai", {
          loginOptions: [
            loginOption("xai-oauth", "xai", "Sign in", "oauth", { groupLabel: "xAI" }),
          ],
        }),
        capability("openai", {
          featured: true,
          quickApiKeySetup: true,
          loginOptions: [
            loginOption("openai-oauth", "openai", "Sign in", "oauth", { groupLabel: "OpenAI" }),
          ],
        }),
        capability("copilot", {
          loginOptions: [
            loginOption("copilot-device", "copilot", "Device code", "device-code", {
              groupLabel: "Copilot",
            }),
          ],
        }),
      ],
    },
  });

  expect(providers.map((provider) => provider.label)).toEqual([
    "Copilot",
    "OpenAI",
    "xAI",
    "Anthropic",
    "Gemini",
  ]);
  expect(providers.filter((provider) => provider.featured).map((provider) => provider.id)).toEqual([
    "openai",
    "anthropic",
  ]);
});

const geminiApiKey = capability("google", {
  apiKeySupported: true,
  quickApiKeySetup: true,
  quickApiKeyGroupLabel: "Gemini API key",
  quickApiKeyLabel: "Gemini API key",
  groupId: "google",
});
const geminiOAuth = capability("gemini", {
  groupId: "google",
  loginOptions: [
    loginOption("gemini-oauth/gemini-oauth", "gemini", "Sign in with Google (AI Ultra)", "oauth", {
      groupLabel: "Google AI Ultra plan",
      featured: true,
    }),
  ],
});

function build(providerCapabilities: ModelAuthStatusResult["providerCapabilities"]) {
  return buildLoginProviders({
    authStatus: { ts: 1, providers: [], providerCapabilities },
    allowQuickApiKey: true,
  });
}

it("shows providers sharing a manifest group as one card that keeps each auth owner", () => {
  expect(build([geminiOAuth, geminiApiKey])).toEqual([
    {
      id: "google",
      label: "Google",
      authProviders: ["gemini", "google"],
      apiKeyProviders: ["google"],
      apiKeyLabel: "Gemini API key",
      choices: [
        expect.objectContaining({ id: "gemini-oauth/gemini-oauth", authProvider: "gemini" }),
      ],
      featured: true,
    },
  ]);
});

it("keeps a lone group member's own name", () => {
  expect(build([geminiApiKey])).toMatchObject([
    { id: "google", label: "Gemini API key", apiKeyLabel: "Gemini API key" },
  ]);
});

it("keeps shared profiles with their sign-in owner and keys with their regional provider", () => {
  const capabilities = ["minimax", "minimax-cn"].map((id) =>
    capability(id, { quickApiKeySetup: true, apiKeySupported: true }),
  );
  const status: ModelAuthStatusResult = {
    ts: 1,
    providerCapabilities: capabilities,
    providers: [
      {
        provider: "minimax-cn",
        authProvider: "minimax",
        displayName: "MiniMax CN",
        status: "ok",
        profiles: [profile("minimax:saved")],
        apiKey: { source: "config" },
      },
    ],
  };
  const groups = build(capabilities);
  const accounts = (owner: string) =>
    providerAccounts(
      groups.find((group) => group.id === owner)!,
      status,
    );
  const shared = accounts("minimax");
  expect(shared[0]?.profiles.map((entry) => entry.profileId)).toEqual(["minimax:saved"]);
  expect(shared[0]?.apiKey).toBeUndefined();
  expect(accounts("minimax-cn")).toMatchObject([{ profiles: [], apiKey: { source: "config" } }]);
});

it("keeps a key form for every key owner a combined card holds", () => {
  const opencode = (provider: string) =>
    capability(provider, {
      apiKeySupported: true,
      quickApiKeySetup: true,
      quickApiKeyGroupLabel: "OpenCode",
      groupId: "opencode",
    });

  const groups = build([opencode("opencode"), opencode("opencode-go")]);
  expect(groups).toMatchObject([
    { id: "opencode", label: "OpenCode", apiKeyProviders: ["opencode", "opencode-go"] },
  ]);
  expect(filterLoginProviders(groups, "opencode-go").map((group) => group.id)).toEqual([
    "opencode",
  ]);
});
