import { describe, expect, it } from "vitest";
import type { ProviderInstallCatalogEntry } from "../plugins/provider-install-catalog.js";
import {
  findSetupCredentialChoice,
  listSetupInferenceAuthOptions,
  listSetupInferenceEnableOptions,
  listSetupInferenceInstallOptions,
  listSetupInferenceManualProviders,
  listSetupInferencePrepareOptions,
} from "./setup-inference-auth-options.js";
import { resolveCandidatePresentation } from "./setup-inference-core.js";

const metaEntry: ProviderInstallCatalogEntry = {
  pluginId: "meta",
  providerId: "meta",
  methodId: "api-key",
  choiceId: "meta-api-key",
  choiceLabel: "Meta API key",
  choiceHint: "Meta Responses API",
  groupId: "meta",
  groupLabel: "Meta",
  onboardingScopes: ["text-inference"],
  label: "Meta",
  origin: "bundled",
  install: { npmSpec: "@openclaw/meta-provider", defaultChoice: "npm" },
};
const presentation = {
  id: "meta-api-key",
  brandId: "meta",
  label: "Meta API key",
  hint: "Meta Responses API",
};

it("infers Anthropic API keys without overriding an explicit setup-token choice", () => {
  const key = {
    ...metaEntry,
    pluginId: "anthropic",
    providerId: "anthropic",
    choiceId: "anthropic-api-key",
    appGuidedSecret: true,
  };
  const token = { ...key, methodId: "setup-token", choiceId: "token" };
  const credential = { type: "api_key" as const, provider: "anthropic", key: "fixture-key" };
  expect(findSetupCredentialChoice([token, key], credential)).toBe(key);
  expect(
    findSetupCredentialChoice([token, key], {
      ...credential,
      setup: {
        authChoice: token.choiceId,
        pluginId: token.pluginId,
        replacement: true,
        modelRef: "anthropic/fixture",
        configJson: "{}",
      },
    }),
  ).toBe(token);
  const other = { ...metaEntry, appGuidedSecret: true };
  expect(findSetupCredentialChoice([token, other], { ...credential, provider: "meta" })).toBe(
    other,
  );
});

describe("setup inference install options", () => {
  it("keeps detected-only choices out of every metadata-only setup row", () => {
    const choice = {
      ...metaEntry,
      assistantVisibility: "detected-only" as const,
      appGuidedAuth: "oauth" as const,
      appGuidedSecret: true,
      appGuidedDiscovery: true,
    };
    expect({
      auth: listSetupInferenceAuthOptions([choice]),
      enable: listSetupInferenceEnableOptions([choice]),
      install: listSetupInferenceInstallOptions([choice], []),
      manual: listSetupInferenceManualProviders([choice]),
      prepare: listSetupInferencePrepareOptions([choice]),
    }).toEqual({ auth: [], enable: [], install: [], manual: [], prepare: [] });
  });

  it.each([
    ["claude-cli", "claude-cli/sonnet", "claude"],
    ["codex-cli", "openai/default", "openai"],
    ["openai-api-key", "openai/default", "openai"],
  ] as const)("presents the provider brand for %s", (kind, modelRef, brandId) => {
    expect(resolveCandidatePresentation({ kind, modelRef }, [])).toEqual({ brandId });
  });

  it("offers a provider-owned wizard without app-specific auth metadata", () => {
    expect(listSetupInferenceAuthOptions([metaEntry])).toEqual([
      expect.objectContaining({ id: "meta-api-key", kind: "install" }),
    ]);
  });
  it("surfaces uninstalled text providers as managed install choices", () => {
    expect(listSetupInferenceInstallOptions([metaEntry], [])).toEqual([
      { ...presentation, groupLabel: "Meta", kind: "install", featured: false },
    ]);
  });

  it("does not duplicate choices already supplied by an installed manifest", () => {
    expect(listSetupInferenceInstallOptions([metaEntry], [metaEntry])).toEqual([]);
  });

  it("preserves the shared presentation fields across guided setup surfaces", () => {
    const choice = {
      ...metaEntry,
      icon: "sparkles",
      website: "https://meta.example",
      appGuidedAuth: "oauth" as const,
      appGuidedSecret: true,
      appGuidedDiscovery: true,
      appGuidedActionLabel: "Connect Meta",
    };

    const guided = { ...presentation, icon: "sparkles", website: "https://meta.example" };
    expect({
      auth: listSetupInferenceAuthOptions([choice]),
      prepare: listSetupInferencePrepareOptions([choice]),
    }).toEqual({
      auth: [{ ...guided, groupLabel: "Meta", kind: "oauth", featured: false }],
      prepare: [{ ...guided, actionLabel: "Connect Meta" }],
    });
    for (const list of [listSetupInferenceEnableOptions, listSetupInferenceManualProviders]) {
      expect(list([choice])[0]).toMatchObject({ ...guided, groupLabel: "Meta" });
    }
  });
});
