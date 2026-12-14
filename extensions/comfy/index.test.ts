import fs from "node:fs";
import {
  registerSingleProviderPlugin,
  resolveProviderPluginChoice,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it } from "vitest";
import plugin from "./index.js";

type ComfyManifest = {
  providerAuthChoices?: Array<{ choiceId?: string; method?: string; provider?: string }>;
  imageGenerationProviderMetadata?: {
    comfy?: { configSignals?: Array<{ rootPath?: string; overlayPath?: string }> };
  };
  configSchema?: {
    properties?: {
      image?: {
        properties?: {
          generate?: unknown;
          edit?: {
            properties?: {
              inputImageNodeIds?: unknown;
              inputImageBindings?: unknown;
              inputImageUploadType?: unknown;
            };
          };
        };
      };
      models?: {
        type?: string;
        additionalProperties?: {
          properties?: {
            generate?: unknown;
            edit?: {
              properties?: { inputImageNodeIds?: unknown; inputImageBindings?: unknown };
            };
          };
        };
      };
    };
  };
};

function readManifest(): ComfyManifest {
  return JSON.parse(
    fs.readFileSync(new URL("./openclaw.plugin.json", import.meta.url), "utf8"),
  ) as ComfyManifest;
}

describe("comfy provider plugin", () => {
  it("registers cloud API-key auth metadata", async () => {
    const provider = await registerSingleProviderPlugin(plugin);

    expect(provider.id).toBe("comfy");
    expect(provider.envVars).toEqual(["COMFY_API_KEY", "COMFY_CLOUD_API_KEY"]);
    expect(provider.auth?.map((method) => method.id)).toEqual(["cloud-api-key"]);

    const choice = resolveProviderPluginChoice({
      providers: [provider],
      choice: "comfy-cloud-api-key",
    });
    expect(choice?.provider.id).toBe("comfy");
    expect(choice?.method.id).toBe("cloud-api-key");
    expect(readManifest().providerAuthChoices).toEqual([
      {
        provider: "comfy",
        method: "cloud-api-key",
        choiceId: "comfy-cloud-api-key",
        choiceLabel: "Comfy Cloud API key",
        choiceHint: "Required for cloud workflows",
        cliOption: "--comfy-api-key <key>",
        cliFlag: "--comfy-api-key",
        cliDescription: "Comfy Cloud API key",
        optionKey: "comfyApiKey",
        groupId: "comfy",
        groupLabel: "ComfyUI",
        groupHint: "Local or cloud workflows",
        onboardingScopes: ["image-generation"],
      },
    ]);
  });

  it("publishes generation/edit and per-model workflow schemas", () => {
    const image = readManifest().configSchema?.properties?.image?.properties;
    expect(image?.generate).toBeDefined();
    expect(image?.edit?.properties?.inputImageNodeIds).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: 10,
    });
    expect(image?.edit?.properties?.inputImageBindings).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: { required: ["nodeId", "targetInputName"] },
    });
    expect(image?.edit?.properties?.inputImageUploadType).toMatchObject({
      enum: ["input", "temp"],
    });

    const models = readManifest().configSchema?.properties?.models;
    expect(models?.type).toBe("object");
    expect(models?.additionalProperties?.properties?.generate).toBeDefined();
    expect(
      models?.additionalProperties?.properties?.edit?.properties?.inputImageNodeIds,
    ).toBeDefined();
    expect(
      models?.additionalProperties?.properties?.edit?.properties?.inputImageBindings,
    ).toBeDefined();

    const signals = readManifest().imageGenerationProviderMetadata?.comfy?.configSignals ?? [];
    expect(
      signals.some(
        (signal) =>
          signal.rootPath === "plugins.entries.comfy.config" && signal.overlayPath === "image.edit",
      ),
    ).toBe(true);
  });
});
