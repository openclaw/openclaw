import { describe, expect, it } from "vitest";
import {
  type OfficialExternalPluginCatalogEntry,
  getOfficialExternalPluginCatalogEntry,
  resolveOfficialExternalPluginInstall,
} from "./official-external-plugin-catalog.js";

function expectCatalogEntry(id: string): OfficialExternalPluginCatalogEntry {
  const entry = getOfficialExternalPluginCatalogEntry(id);
  if (entry === undefined) {
    throw new Error(`Expected external plugin catalog entry for ${id}`);
  }
  return entry;
}

describe("official external plugin catalog vendor pins", () => {
  it("pins the vendor-maintained Telnyx provider to the reviewed npm artifact", () => {
    const entry = expectCatalogEntry("telnyx");

    expect(entry).toMatchObject({
      name: "@telnyx/openclaw-provider",
      source: "external",
      kind: "provider",
      openclaw: {
        plugin: { id: "telnyx", label: "Telnyx" },
        providers: [
          {
            id: "telnyx",
            name: "Telnyx",
            docs: "/providers/telnyx",
            envVars: ["TELNYX_API_KEY"],
            authChoices: [
              {
                method: "api-key",
                choiceId: "telnyx-api-key",
                choiceLabel: "Telnyx API key",
                choiceHint: "OpenAI-compatible Telnyx AI inference endpoint",
                groupId: "telnyx",
                groupLabel: "Telnyx",
                groupHint: "OpenAI-compatible Telnyx AI inference endpoint",
                optionKey: "telnyxApiKey",
                cliFlag: "--telnyx-api-key",
                cliOption: "--telnyx-api-key <key>",
                cliDescription: "Telnyx API key",
                onboardingScopes: ["text-inference"],
              },
            ],
          },
        ],
      },
    });
    expect(resolveOfficialExternalPluginInstall(entry)).toEqual({
      clawhubSpec: "clawhub:@telnyx/openclaw-provider@0.2.0",
      npmSpec: "@telnyx/openclaw-provider@0.2.0",
      defaultChoice: "npm",
      expectedIntegrity:
        "sha512-htqOJfPx+TlLWE/nmpdJJVgrg8zDqRIX87smzY3CnKcdJPlx51Rc1kWzarvE+2hvhpm2lzD5sKkxRSIWKz2AaA==",
      minHostVersion: ">=2026.8.1",
    });
  });

  it("pins the vendor-maintained HIPS provider to the reviewed npm artifact", () => {
    const entry = expectCatalogEntry("hips");

    expect(entry).toMatchObject({
      name: "@hips-ai/openclaw-provider-hips",
      source: "external",
      kind: "provider",
      openclaw: {
        plugin: { id: "hips", label: "HIPS" },
        providers: [
          {
            id: "hips",
            name: "HIPS",
            docs: "/providers/hips",
            envVars: ["HIPS_API_KEY"],
            authChoices: [
              {
                method: "api-key",
                choiceId: "hips-api-key",
                choiceLabel: "HIPS API key",
                choiceHint: "Models on a distributed GPU network",
                groupId: "hips",
                groupLabel: "HIPS",
                groupHint: "Models on a distributed GPU network",
                optionKey: "hipsApiKey",
                cliFlag: "--hips-api-key",
                cliOption: "--hips-api-key <key>",
                cliDescription: "HIPS API key",
                onboardingScopes: ["text-inference"],
              },
            ],
          },
        ],
        contracts: {
          embeddingProviders: ["hips"],
          imageGenerationProviders: ["hips"],
          mediaUnderstandingProviders: ["hips"],
          speechProviders: ["hips"],
        },
      },
    });
    expect(resolveOfficialExternalPluginInstall(entry)).toEqual({
      clawhubSpec: "clawhub:@hips-ai/openclaw-provider-hips@0.1.2",
      npmSpec: "@hips-ai/openclaw-provider-hips@0.1.2",
      defaultChoice: "npm",
      expectedIntegrity:
        "sha512-CH48Dd1cD2bgfVSlkMZPsH0ICY8XeBVPqDfaaljwexG9k/7kFa/fzY2UNzySidjBrytsjbA/UDC0ewgpL/UrIg==",
      minHostVersion: ">=2026.12.22",
    });
  });
});
