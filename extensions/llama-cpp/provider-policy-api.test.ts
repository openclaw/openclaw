import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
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
  const launch = (service: { command: string; args: string[]; env: NodeJS.ProcessEnv }) =>
    resolveLocalServiceArgs({ ...service, getEnv: (name) => service.env[name] });
  const managed = () => ({
    command: resolveManagedLlamaServerPaths().command,
    args: ["--host", "127.0.0.1", "--port", "19432", "--models-preset", "/fixture/models.ini"],
    env: { FLAG: "1" },
  });
  it("reloads saved models without persisting a launch default across Gateway environments", async () => {
    const saved = JSON.stringify({
      models: [{ id: "custom", params: { modelPath: "/fixture/model.gguf" } }],
      localService: managed(),
    });
    const row = JSON.parse(saved) as {
      models: unknown[];
      localService: ReturnType<typeof managed>;
    };
    const service = row.localService;
    expect(await launch(service)).toEqual([...service.args, "--cors-origins", "localhost"]);
    expect(JSON.stringify(row)).toBe(saved);
    expect(
      await launch({
        ...service,
        env: { ...service.env, LLAMA_ARG_CORS_ORIGINS: "http://localhost:4000" },
      }),
    ).toBe(service.args);
  });
  it("applies the default only to all-loopback listeners", async () => {
    const service = managed();
    for (const value of ["127.0.0.1,::1", "127.0.0.1,", '"127.0.0.1",,"::1",']) {
      const args = ["--host", value];
      expect(await launch({ ...service, args })).toEqual([...args, "--cors-origins", "localhost"]);
    }
    const mixed = ["--host", "127.0.0.1,0.0.0.0"];
    expect(await launch({ ...service, args: mixed })).toBe(mixed);
  });
  it("reads native user policy without treating named model sections as defaults", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "llama-policy-"));
    try {
      const dir = path.join(root, "llama.cpp");
      mkdirSync(dir);
      const file = path.join(dir, "config.ini");
      const service = {
        ...managed(),
        args: ["--port", "19432"],
        env: { XDG_CONFIG_HOME: root, APPDATA: root },
      };
      for (const policy of [
        "[*]\ncors-origins = http://localhost:4000",
        "[default]\nhost = 0.0.0.0",
        "[default]\nhost = 0.0.0.0\nLLAMA_ARG_HOST = 127.0.0.1",
        "[default]\nLLAMA_ARG_HOST = 127.0.0.1\nhost = 0.0.0.0",
        "LLAMA_ARG_CORS_ORIGINS = http://localhost:4000",
      ]) {
        writeFileSync(file, policy);
        expect(await launch(service)).toBe(service.args);
      }
      for (const policy of [
        "[model]\nhost = 0.0.0.0",
        "[*]\nhost = 127.0.0.1\nLLAMA_ARG_HOST = 0.0.0.0",
        "[default]\ncors-origins = http://localhost:4000\n[default]\nport = 19432",
        "[*]\nhost = 0.0.0.0\n[*]\nport = 19432",
      ]) {
        writeFileSync(file, policy);
        expect(await launch(service)).toEqual([...service.args, "--cors-origins", "localhost"]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("uses the effective binding and preserves explicit policy and custom commands", async () => {
    const service = managed();
    const args = service.args.slice(2);
    expect(await launch({ ...service, args })).toEqual([...args, "--cors-origins", "localhost"]);
    for (const candidate of [
      { ...service, command: path.resolve("/custom/llama-server") },
      { ...service, command: service.command.replace("b12774", "b10809") },
      { ...service, args, env: { LLAMA_ARG_HOST: "0.0.0.0" } },
      { ...service, args: ["--host=0.0.0.0"] },
      { ...service, args: [...args, "--cors_origins", "http://localhost:4000"] },
      { ...service, args: [...args, "--cors-origins=http://localhost:4000"] },
    ]) {
      expect(await launch(candidate)).toBe(candidate.args);
    }
  });
  it("admits verified native authorities without HTTP browser grants", async () => {
    const service = managed();
    const ctx = {
      ...service,
      getEnv: () => undefined,
      baseUrl: "https://inference.internal:19432/v1",
      healthUrl: undefined,
      resolveHost: async () => [{ address: "127.0.0.1" }],
    };
    expect((await resolveLocalServiceArgs(ctx)).at(-1)).toBe(
      "openclaw-native://inference.internal:19432",
    );
    expect(
      (await resolveLocalServiceArgs({ ...ctx, baseUrl: "http://127.0.0.1:19432/v1" })).at(-1),
    ).toBe("localhost");
    expect(
      (
        await resolveLocalServiceArgs({
          ...ctx,
          resolveHost: async () => [{ address: "127.0.0.1" }, { address: "192.0.2.1" }],
        })
      ).at(-1),
    ).toBe("localhost");
    expect(
      (
        await resolveLocalServiceArgs({
          ...ctx,
          resolveHost: async () => [{ address: "127.0.0.2" }],
        })
      ).at(-1),
    ).toBe("localhost");
    expect(
      (
        await resolveLocalServiceArgs({ ...ctx, healthUrl: "http://probe.internal:19432/health" })
      ).at(-1),
    ).toBe("openclaw-native://inference.internal:19432,openclaw-native://probe.internal:19432");
  });
  it("supports configured health and inference proxies on a separate port", async () => {
    const ctx = {
      ...managed(),
      getEnv: () => undefined,
      baseUrl: "http://other.internal:19433/v1",
      healthUrl: "http://proxy.internal:19433/ready",
      resolveHost: async () => [{ address: "127.0.0.2" }],
    };
    expect((await resolveLocalServiceArgs(ctx)).at(-1)).toBe(
      "openclaw-native://other.internal:19433,openclaw-native://proxy.internal:19433",
    );
    expect((await resolveLocalServiceArgs({ ...ctx, healthUrl: undefined })).at(-1)).toBe(
      "openclaw-native://other.internal:19433",
    );
    expect(
      (
        await resolveLocalServiceArgs({
          ...ctx,
          resolveHost: async () => [{ address: "127.0.0.1" }, { address: "192.0.2.1" }],
        })
      ).at(-1),
    ).toBe("localhost");
  });
  it("compares expanded and compressed IPv6 loopback listeners by address", async () => {
    const ctx = {
      ...managed(),
      args: ["--host", "0:0:0:0:0:0:0:1", "--port", "19432"],
      getEnv: () => undefined,
      baseUrl: "http://inference.internal:19432/v1",
      resolveHost: async () => [{ address: "::1" }],
    };
    expect((await resolveLocalServiceArgs(ctx)).at(-1)).toBe(
      "openclaw-native://inference.internal:19432",
    );
  });
  it("admits both configured aliases regardless of which model starts the service", async () => {
    const configuredBaseUrls = ["http://a.internal:19432/v1", "http://b.internal:19432/v1"];
    for (const baseUrl of configuredBaseUrls) {
      const result = await resolveLocalServiceArgs({
        ...managed(),
        baseUrl,
        configuredBaseUrls,
        healthUrl: "http://127.0.0.1:19432/health",
        getEnv: () => undefined,
        resolveHost: async () => [{ address: "127.0.0.1" }],
      });
      expect(result.at(-1)).toBe(
        "openclaw-native://a.internal:19432,openclaw-native://b.internal:19432",
      );
    }
  });
});
