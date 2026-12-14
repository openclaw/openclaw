import { expect, test } from "vitest";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { projectSessionsPatchEntry } from "./sessions-patch.js";
import {
  MAIN_SESSION_KEY,
  expectPatchError,
  expectPatchOk,
  mainStoreEntry,
} from "./sessions-patch.test-support.js";

test("does not save a new Ultrafast selection for a Fast-only Responses model", async () => {
  const entry: ModelCatalogEntry = {
    provider: "openai",
    id: "speed-fixture",
    name: "Speed fixture",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    compat: { supportedServiceTiers: ["default", "priority"] },
  };
  const selectSpeed = (fastMode: true | "ultrafast") =>
    projectSessionsPatchEntry({
      cfg: { agents: { defaults: { model: "openai/speed-fixture" } } },
      storeKey: MAIN_SESSION_KEY,
      isLabelInUse: () => false,
      preparedAgentRuntime: "openclaw",
      patch: { key: MAIN_SESSION_KEY, model: "openai/speed-fixture", fastMode },
      loadGatewayModelCatalogSnapshot: async () => ({ entries: [entry], routeVariants: [entry] }),
    });
  expectPatchError(await selectSpeed("ultrafast"), "Ultrafast is not supported");
  expect(expectPatchOk(await selectSpeed(true)).fastMode).toBe(true);
});

test.each([
  {
    level: "max",
    logical: { compat: { supportedReasoningEfforts: ["high"] } },
    route: { compat: { supportedReasoningEfforts: ["max"] } },
    accepted: true,
  },
  {
    level: "max",
    logical: { compat: { supportedReasoningEfforts: ["max"] } },
    route: { compat: { supportedReasoningEfforts: ["high"] } },
    accepted: false,
  },
  { level: "low", logical: { reasoning: false }, route: { reasoning: true }, accepted: false },
  { level: "low", logical: { reasoning: true }, route: { reasoning: false }, accepted: true },
])(
  "validates $level against the selected runtime route (accepted=$accepted)",
  async ({ level, logical, route, accepted }) => {
    const entry: ModelCatalogEntry = {
      provider: "runtime-fixture",
      id: "reasoner",
      name: "Reasoner",
      reasoning: true,
      ...logical,
    };
    const result = await projectSessionsPatchEntry({
      cfg: { agents: { defaults: { model: "runtime-fixture/reasoner" } } },
      storeKey: MAIN_SESSION_KEY,
      existingEntry: mainStoreEntry({})[MAIN_SESSION_KEY],
      isLabelInUse: () => false,
      preparedAgentRuntime: "fixture-native",
      patch: { key: MAIN_SESSION_KEY, thinkingLevel: level },
      loadGatewayModelCatalogSnapshot: async () => ({
        entries: [entry],
        routeVariants: [entry, { ...entry, nativeRuntime: "fixture-native", ...route }],
      }),
    });

    if (accepted) {
      expect(expectPatchOk(result).thinkingLevel).toBe(level);
    } else {
      expectPatchError(result, `thinkingLevel "${level}" is not supported`);
    }
  },
);
