import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { inspectEmbeddingProviderSetup, resolveLocalServiceArgs } from "./provider-policy-api.js";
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
  it("reloads saved models without persisting a launch default across Gateway environments", () => {
    const saved = JSON.stringify({
      models: [{ id: "custom", params: { modelPath: "/fixture/model.gguf" } }],
      localService: managed(),
    });
    const row = JSON.parse(saved) as {
      models: unknown[];
      localService: ReturnType<typeof managed>;
    };
    const service = row.localService;
    expect(resolveLocalServiceArgs(service)).toEqual([
      ...service.args,
      "--cors-origins",
      "localhost",
    ]);
    expect(JSON.stringify(row)).toBe(saved);
    expect(
      resolveLocalServiceArgs({
        ...service,
        env: { ...service.env, LLAMA_ARG_CORS_ORIGINS: "http://localhost:4000" },
      }),
    ).toBe(service.args);
  });
  it("uses the effective binding and preserves explicit policy and custom commands", () => {
    const service = managed();
    const args = service.args.slice(2);
    expect(resolveLocalServiceArgs({ ...service, args })).toEqual([
      ...args,
      "--cors-origins",
      "localhost",
    ]);
    for (const candidate of [
      { ...service, command: path.resolve("/custom/llama-server") },
      { ...service, command: service.command.replace("b12774", "b10809") },
      { ...service, args, env: { LLAMA_ARG_HOST: "0.0.0.0" } },
      { ...service, args: ["--host=0.0.0.0"] },
      { ...service, args: [...args, "--cors_origins", "http://localhost:4000"] },
      { ...service, args: [...args, "--cors-origins=http://localhost:4000"] },
    ]) {
      expect(resolveLocalServiceArgs(candidate)).toBe(candidate.args);
    }
  });
});
