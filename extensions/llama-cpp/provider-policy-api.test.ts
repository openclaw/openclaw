import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it, vi } from "vitest";
import { inspectEmbeddingProviderSetup, normalizeConfig } from "./provider-policy-api.js";
import { buildLlamaCppProviderConfig } from "./src/defaults.js";
import { resolveManagedLlamaServerPaths } from "./src/llama-server-assets.js";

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
});

describe("saved managed server launch policy", () => {
  const managed = () => ({
    command: resolveManagedLlamaServerPaths().command,
    args: ["--host", "127.0.0.1", "--port", "19432", "--models-preset", "/fixture/models.ini"],
    env: { FLAG: "1" },
  });
  const normalize = (localService: ReturnType<typeof managed>) => {
    const providerConfig = {
      baseUrl: "http://127.0.0.1:19432/v1",
      models: [],
      localService,
    };
    return { providerConfig, result: normalizeConfig({ provider: "llama-cpp", providerConfig }) };
  };

  it("adds the default once to saved launcher configuration without changing the provider endpoint", () => {
    const localService = managed();
    const { providerConfig, result } = normalize(localService);
    expect(result).toEqual({
      ...providerConfig,
      localService: {
        ...localService,
        args: [...localService.args, "--cors-origins", "localhost"],
      },
    });
    expect(providerConfig.localService.args).not.toContain("--cors-origins");
    expect(normalizeConfig({ provider: "llama-cpp", providerConfig: result })).toBe(result);
  });

  it("preserves a saved service with an origin policy inherited from the Gateway", () => {
    vi.stubEnv("LLAMA_ARG_CORS_ORIGINS", "http://localhost:4000");
    try {
      const { providerConfig, result } = normalize(managed());
      expect(result).toBe(providerConfig);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("preserves external executables, retired runtimes, authored policy and non-default bindings", () => {
    const localService = managed();
    for (const service of [
      { ...localService, command: path.resolve("/custom/llama-server") },
      {
        ...localService,
        command: path.resolve(
          path.dirname(localService.command),
          "..",
          "..",
          "b10809",
          path.basename(path.dirname(localService.command)),
          path.basename(localService.command),
        ),
      },
      { ...localService, args: [...localService.args, "--cors-origins=http://localhost:4000"] },
      {
        ...localService,
        env: { ...localService.env, LLAMA_ARG_CORS_ORIGINS: "http://localhost:4000" },
      },
      { ...localService, args: ["--host=0.0.0.0"] },
    ]) {
      const { providerConfig, result } = normalize(service);
      expect(result).toBe(providerConfig);
    }
  });
});
