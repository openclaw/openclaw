import { expect, it } from "vitest";
import { generateModelProfileModules } from "../../scripts/generate-model-profile-base.mjs";
import { resolveBuiltInModelProfile } from "../../src/agents/model-profiles/built-in.js";
import { BUILT_IN_MODEL_PROFILE_IDS } from "../../src/agents/model-profiles/public-ids.generated.js";

it("publishes the baseline and each host-bound profile exactly once", () => {
  const { resolved } = resolveBuiltInModelProfile({ runtime: "embedded", task: "chat" });
  expect(resolved.selection.source).toBe("baseline");
  const registered = new Set([
    resolved.profileId,
    ...resolved.diagnostics.map(({ profileId }) => profileId),
  ]);
  expect(BUILT_IN_MODEL_PROFILE_IDS.toSorted()).toEqual([...registered].toSorted());
});

it("does not publish reporting identities for caller-supplied inventories", async () => {
  const outputs = await generateModelProfileModules([
    ["OPENAI", "extensions/openai/model-profiles/openai.yml"],
  ]);
  expect(outputs.has("src/agents/model-profiles/openai.generated.ts")).toBe(true);
  expect(outputs.has("src/agents/model-profiles/public-ids.generated.ts")).toBe(false);
});
