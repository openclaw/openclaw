import { expect, it } from "vitest";
import { generateModelProfileModules } from "../../scripts/generate-model-profile-base.mjs";
import { resolvePreparedBuiltInProfile } from "../../src/agents/model-profiles/built-in-registry.js";
import { BUILT_IN_MODEL_PROFILE_IDS } from "../../src/agents/model-profiles/public-ids.generated.js";

it("publishes the base and each selectable built-in profile exactly once", () => {
  const bindings = resolvePreparedBuiltInProfile.prepared.data.registry.bindings;
  expect(BUILT_IN_MODEL_PROFILE_IDS.toSorted()).toEqual(
    [...new Set(["openclaw/base", ...bindings.map(({ profileId }) => profileId)])].toSorted(),
  );
});

it("does not publish reporting identities for caller-supplied inventories", async () => {
  const outputs = await generateModelProfileModules([
    ["OPENAI", "extensions/openai/model-profiles/openai.yml"],
  ]);
  expect(outputs.has("src/agents/model-profiles/openai.generated.ts")).toBe(true);
  expect(outputs.has("src/agents/model-profiles/public-ids.generated.ts")).toBe(false);
});
