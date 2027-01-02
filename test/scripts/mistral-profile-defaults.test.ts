import { expect, it } from "vitest";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { expectPublishedProfileDefaults } from "./model-profile-publication.test-support.js";

const profileGroups = [
  {
    profileId: "openclaw/mistral-5",
    level: "high",
    models: ["mistral-5-flash", "mistral-5-0-flash", "mistral-5-nano", "mistral-5-0-nano"],
  },
  {
    profileId: "openclaw/mistral-large-4",
    level: "high",
    models: ["mistral-large-latest", "mistral-large-4", "mistral-large-4-0"],
  },
  {
    profileId: "openclaw/mistral-medium-3-5",
    level: "off",
    models: ["mistral-medium-3-5"],
  },
  {
    profileId: "openclaw/mistral-small-4",
    level: "off",
    models: ["mistral-small-latest", "mistral-small-2603"],
  },
  {
    profileId: "openclaw/mistral-zai-glm-5-3",
    level: "high",
    models: [
      "zai-glm-5-3",
      "zai-glm-5",
      "zai-glm-latest",
      "glm-5-latest",
      "glm-5-latest-short",
      "zai-glm-5-3-flash",
    ],
  },
] as const;

const compiledProfiles = profileGroups.flatMap(({ models, profileId, level }) =>
  models.map((modelId) => ({ modelId, profileId, level })),
);

it.each(compiledProfiles)(
  "admits $modelId with its own compiled profile origin",
  ({ modelId, profileId, level }) => {
    const {
      modelProfile: { resolved },
    } = prepareCandidateModelProfile({
      provider: "mistral",
      modelId,
      wireModelId: modelId,
      runtime: "openclaw",
    });
    expect(resolved.profileId).toBe(profileId);
    expect(resolved.selection.source).toBe("model");
    expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
    expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level });
    expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
      profileId,
      inherited: false,
    });
  },
);

const installedProfiles = Object.fromEntries(
  compiledProfiles.map(({ modelId, profileId }) => [modelId, profileId]),
);
const expectedDefaults = {
  "codestral-latest": undefined,
  "devstral-medium-latest": undefined,
  "mistral-medium-2508": undefined,
  "ministral-3b-latest": undefined,
  "ministral-3b-2512": undefined,
  "ministral-8b-latest": undefined,
  "ministral-8b-2512": undefined,
  "ministral-14b-latest": undefined,
  "ministral-14b-2512": undefined,
  "zai-glm-5-4": undefined,
  "deepseek-v4-1-flash-1017": undefined,
  ...Object.fromEntries(compiledProfiles.map(({ modelId, level }) => [modelId, level])),
};

it.each([
  ["mistral-5-flash", "low"],
  ["mistral-small-latest", "high"],
] as const)(
  "publishes and admits all catalog rows, with %s as the selected model",
  async (modelId, alternate) => {
    await expectPublishedProfileDefaults({
      pluginDir: "mistral",
      provider: "mistral",
      providerCatalogEntry: null,
      profileSource: "compiled",
      modelId,
      alternate,
      installedProfiles,
      expectedDefaults,
    });
  },
);
