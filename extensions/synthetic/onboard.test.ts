import { expect, it } from "vitest";
import { applySyntheticConfig, SYNTHETIC_DEFAULT_MODEL_REF } from "./api.js";

it("configures Synthetic's Anthropic endpoint and recommended-model alias", () => {
  const cfg = applySyntheticConfig({});
  const provider = cfg.models?.providers?.synthetic;
  expect(provider).toMatchObject({
    baseUrl: "https://api.synthetic.new/anthropic",
    api: "anthropic-messages",
  });
  expect(provider?.models.map((model) => model.id)).toContain("syn:large:text");
  expect(cfg.agents?.defaults?.models?.[SYNTHETIC_DEFAULT_MODEL_REF]).toEqual({
    alias: "Synthetic",
  });
  expect(cfg.agents?.defaults?.model).toEqual({
    primary: "synthetic/syn:large:text",
  });
});
