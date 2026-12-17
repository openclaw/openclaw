import { describe, expect, it } from "vitest";
import {
  assertAllowedCompletionModel,
  assertAllowedModelOverride,
  resolveAuthorityModelPolicy,
} from "./runtime-model-policy.js";

describe("shared runtime model policy", () => {
  it.each([
    ["ollama/ollama/team-vision:latest", "ollama/team-vision:latest"],
    ["ollama/team-vision:latest", "ollama/ollama/team-vision:latest"],
  ])("allows only the configured Ollama tag %s", (allowed, other) => {
    const policy = resolveAuthorityModelPolicy({ allowedCompletionModels: [allowed] });
    const check = (resolvedModelRef: string) =>
      assertAllowedCompletionModel({ resolvedModelRef, authorityPolicy: policy });
    expect(() => check(allowed)).not.toThrow();
    expect(() => check(other)).toThrow("not allowlisted");
  });

  it.each([
    ["kimi/kimi-code", "kimi/kimi-for-coding"],
    ["kimi/k2p5", "kimi/kimi-for-coding"],
    ["kimi/k3[1m]", "kimi/k3"],
    ["particle/particle-1", "particle/particle-ai/particle-1"],
    ["xai/grok-4.7-latest", "xai/grok-4.7"],
  ])("requires the resolved target for manifest alias %s", (alias, resolvedModelRef) => {
    const check = (allowed: string) => ({
      resolvedModelRef,
      pluginPolicyId: undefined,
      pluginPolicy: undefined,
      authorityPolicy: resolveAuthorityModelPolicy({
        allowModelOverride: true,
        allowedModels: [allowed],
        allowedCompletionModels: [allowed],
      }),
    });
    for (const enforce of [assertAllowedCompletionModel, assertAllowedModelOverride]) {
      expect(() => enforce(check(resolvedModelRef))).not.toThrow();
      expect(() => enforce(check(alias))).toThrow("not allowlisted");
    }
  });

  it.each(["completion", "override"] as const)(
    "intersects independent host/plugin %s restrictions, including wildcard grants",
    (kind) => {
      const policy = (models: string[]) =>
        resolveAuthorityModelPolicy({
          allowModelOverride: true,
          allowedModels: models,
          allowedCompletionModels: models,
        });
      const check = (host: string[], plugin: string[]) => {
        const params = {
          resolvedModelRef: "fixture/selected",
          pluginPolicyId: "consumer",
          authorityPolicy: policy(host),
          pluginPolicy: policy(plugin),
        };
        return kind === "completion"
          ? assertAllowedCompletionModel(params)
          : assertAllowedModelOverride(params);
      };
      expect(() => check(["*"], ["fixture/other"])).toThrow("not allowlisted");
      expect(() => check(["fixture/other"], ["*"])).toThrow("not allowlisted");
      expect(() => check(["*"], [])).toThrow("no valid models");
      expect(() => check(["fixture/selected"], ["*"])).not.toThrow();
    },
  );
});
