import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { inspectEmbeddingProviderSetup } from "./provider-policy-api.js";
import { buildLlamaCppProviderConfig } from "./src/defaults.js";

describe("llama.cpp embedding setup policy", () => {
  it("reports the direct-start managed setup blocker with the supported CLI remediation", () => {
    expect(
      inspectEmbeddingProviderSetup({ config: {}, env: {}, agentId: "main", provider: "local" }),
    ).toEqual({
      provider: "local",
      reason: expect.stringMatching(/llama-server.*node-llama-cpp.*degraded/),
      requirement: "managed-llama-cpp-setup",
      fixHint:
        "Run `openclaw models --agent main auth login --provider llama-cpp --method local` in an interactive terminal, then rerun this check.",
    });
  });

  it("accepts managed config produced by the models auth CLI without mutating it", () => {
    const provider = buildLlamaCppProviderConfig({
      managed: {
        command: "/managed/llama-server",
        baseUrl: "http://127.0.0.1:19432/v1",
        healthUrl: "http://127.0.0.1:19432/health",
        args: ["--models-preset", "/managed/models.ini"],
      },
    });
    const config: OpenClawConfig = { models: { providers: { "llama-cpp": provider } } };
    const configBefore = JSON.stringify(config);

    expect(
      inspectEmbeddingProviderSetup({ config, env: {}, agentId: "main", provider: "local" }),
    ).toBeNull();
    expect(JSON.stringify(config)).toBe(configBefore);
  });

  it("does not apply managed setup to a non-local memory provider", () => {
    expect(
      inspectEmbeddingProviderSetup({ config: {}, env: {}, agentId: "main", provider: "openai" }),
    ).toBeNull();
  });

  it.each([
    [{ OPENCLAW_PROFILE: "default" }, "--profile default"],
    [{ OPENCLAW_PROFILE: "work" }, "--profile work"],
    [{ OPENCLAW_CONTAINER_HINT: "demo" }, "--container demo"],
  ])("keeps the selected CLI context in the managed setup fixHint for %j", (env, selector) => {
    expect(
      inspectEmbeddingProviderSetup({ config: {}, env, agentId: "main", provider: "local" }),
    ).toEqual({
      provider: "local",
      reason: expect.stringMatching(/llama-server.*node-llama-cpp.*degraded/),
      requirement: "managed-llama-cpp-setup",
      fixHint:
        `Run \`openclaw ${selector} models --agent main auth login --provider llama-cpp --method local\` ` +
        "in an interactive terminal, then rerun this check.",
    });
  });
});
