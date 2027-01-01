import { expect, it } from "vitest";
import { generateModelProfileModules } from "../../scripts/generate-model-profile-base.mjs";
import { resolvePreparedBuiltInProfile } from "../../src/agents/model-profiles/built-in-registry.js";
import { PLUGIN_MODEL_PROFILE_ANCESTORS } from "../../src/agents/model-profiles/plugin-bindings.generated.js";
import { BUILT_IN_MODEL_PROFILE_IDS } from "../../src/agents/model-profiles/public-ids.generated.js";

it("publishes every selectable built-in profile exactly once", () => {
  const privateIds = new Set(
    PLUGIN_MODEL_PROFILE_ANCESTORS.map(({ metadata }) => metadata.namespace + "/" + metadata.name),
  );
  const registered = Object.keys(resolvePreparedBuiltInProfile.prepared.data.profiles);
  expect(registered).toEqual(expect.arrayContaining([...privateIds]));
  expect(BUILT_IN_MODEL_PROFILE_IDS.toSorted()).toEqual(
    registered.filter((profileId) => !privateIds.has(profileId)).toSorted(),
  );
});

it("does not publish reporting identities for caller-supplied inventories", async () => {
  const outputs = await generateModelProfileModules([
    ["OPENAI", "extensions/openai/model-profiles/openai.yml"],
  ]);
  expect(outputs.has("src/agents/model-profiles/openai.generated.ts")).toBe(true);
  expect(outputs.has("src/agents/model-profiles/public-ids.generated.ts")).toBe(false);
});
