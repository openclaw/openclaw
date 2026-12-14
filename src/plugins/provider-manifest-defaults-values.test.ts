import type { ModelCatalogModel } from "@openclaw/model-catalog-core/model-catalog-types";
import { expect, it } from "vitest";
import { projectModelProfileDefaultValue } from "./provider-manifest-defaults-values.js";

it("projects the YAML scalar over the raw baseline without mutation or ownership", () => {
  const model: ModelCatalogModel = Object.freeze({
    id: "fixture",
    reasoning: true,
    thinkingLevelMap: Object.freeze({ high: "high", low: "low" }),
    compat: Object.freeze({
      defaultThinkingLevel: "low",
      thinkingLevels: ["low", "high"],
      supportedReasoningEfforts: ["low", "high"],
      supportsTools: true,
    }),
  });
  const projected = projectModelProfileDefaultValue(model, "high");
  expect(projected).toEqual({
    ...model,
    compat: { ...model.compat, defaultThinkingLevel: "high" },
  });
  expect(projected).not.toBe(model);
  expect(projected.compat).not.toBe(model.compat);
  expect(model.compat?.defaultThinkingLevel).toBe("low");
  expect(Object.getOwnPropertySymbols(projected)).toEqual([]);
  expect(Object.getOwnPropertySymbols(projected.compat!)).toEqual([]);
});

it("adds the scalar to a row with no compat fields", () => {
  const model: ModelCatalogModel = { id: "fixture" };
  expect(projectModelProfileDefaultValue(model, "high")).toEqual({
    id: "fixture",
    compat: { defaultThinkingLevel: "high" },
  });
  expect(model).toEqual({ id: "fixture" });
});
