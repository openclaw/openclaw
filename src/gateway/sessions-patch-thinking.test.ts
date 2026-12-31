import { expect, test } from "vitest";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { resolveSessionPatchThinkingProfile } from "./sessions-patch-thinking.js";

const configured: ModelCatalogEntry = {
  provider: "demo",
  id: "x",
  name: "x",
  api: "openai-completions",
  baseUrl: "https://demo.invalid/v1",
  reasoning: true,
  compat: { thinkingLevels: ["low"], defaultThinkingLevel: "low" },
};

const otherEndpoint: ModelCatalogEntry = {
  ...configured,
  baseUrl: "https://other.invalid/v1",
  compat: { thinkingLevels: ["max"], defaultThinkingLevel: "max" },
};

test("sessions.patch thinking profile uses the configured endpoint's levels", () => {
  const profile = resolveSessionPatchThinkingProfile({
    provider: "demo",
    model: "x",
    agentRuntime: "openclaw",
    catalog: { entries: [configured], routeVariants: [otherEndpoint, configured] },
  });
  const levels = profile.levels.map((level) => level.id);
  expect(levels).toContain("low");
  expect(levels).not.toContain("max");
});

test("sessions.patch thinking profile keeps native runtime variants", () => {
  const native = {
    ...otherEndpoint,
    nativeRuntime: "fixture-native",
    compat: { supportedReasoningEfforts: ["max"] },
  };
  const profile = resolveSessionPatchThinkingProfile({
    provider: "demo",
    model: "x",
    agentRuntime: "fixture-native",
    catalog: { entries: [configured], routeVariants: [configured, native] },
  });
  expect(profile.levels.map((level) => level.id)).toContain("max");
});
