import { expect, it } from "vitest";
import { generateModelProfileModules } from "../../scripts/generate-model-profile-base.mjs";
import { builtInProfileRegistry } from "../../src/agents/model-profiles/built-in.js";
import { BUILT_IN_MODEL_PROFILE_IDS } from "../../src/agents/model-profiles/public-ids.generated.js";

it("publishes every registered built-in profile exactly once", () => {
  expect(BUILT_IN_MODEL_PROFILE_IDS.toSorted()).toEqual(
    Object.keys(builtInProfileRegistry.data.profiles).toSorted(),
  );
});

it("does not publish reporting identities for caller-supplied inventories", async () => {
  const outputs = await generateModelProfileModules([
    ["OPENAI", "extensions/openai/model-profiles/openai.yml"],
  ]);
  expect(outputs.has("src/agents/model-profiles/openai.generated.ts")).toBe(true);
  expect(outputs.has("src/agents/model-profiles/public-ids.generated.ts")).toBe(false);
});
